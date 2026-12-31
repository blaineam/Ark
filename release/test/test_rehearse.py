"""The rehearsal must catch a leak, a missing place and an unnamed place, and pass a workflow that follows the rule.
python3 -m unittest discover -s release/test"""
import json, subprocess, sys, tempfile, unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / "rehearse"))
import rehearse  # noqa: E402
from expr import condition, evaluate  # noqa: E402

CONFIG = {"version": "1.2.3", "tags": [{"prefix": "v", "destinations": [
    {"name": "pre-release", "who": "testers", "match": r"^gh release create .*--prerelease"},
    {"name": "release", "who": "everyone", "match": r"^gh release create "},
    {"name": "store", "who": "everyone", "match": r"^\S*store\.mjs submit"}]}]}

GOOD = """
on: { push: { tags: ['v*'] }, workflow_dispatch: {} }
jobs:
  channel:
    runs-on: ubuntu-latest
    outputs: { production: "${{ steps.c.outputs.production }}", release: "${{ steps.c.outputs.release }}" }
    steps:
      - id: c
        uses: blaineam/ark/release@main
  publish:
    needs: channel
    if: needs.channel.outputs.release == 'true'
    runs-on: ubuntu-latest
    steps:
      - env: { PRODUCTION: "${{ needs.channel.outputs.production }}" }
        run: |
          kind=(--latest); [ "$PRODUCTION" = true ] || kind=(--prerelease)
          gh release create "$GITHUB_REF_NAME" "${kind[@]}"
  store:
    needs: [channel, publish]
    if: needs.channel.outputs.production == 'true'
    runs-on: ubuntu-latest
    steps:
      - run: node store.mjs submit
"""


TESTS = """
run-name: "${{ inputs.scope == 'full' && 'Full run' || 'Changed parts' }} ${{ github.ref_name }}"
on: { push: { branches: [main] }, workflow_dispatch: { inputs: { scope: { default: changed } } } }
jobs:
  lint: { runs-on: ubuntu-latest, steps: [] }
  qa: { name: "qa / ${{ matrix.suite }}", runs-on: ubuntu-latest, steps: [] }
"""
STAGES = {**{s: "not in this test" for s in rehearse.STAGES}, "lint": [{"workflow": "tests.yml", "jobs": "lint"}], "qa": [{"workflow": "tests.yml", "jobs": "qa / iphone"}]}
READY = {".release.json": json.dumps({"stages": STAGES}), ".github/workflows/tests.yml": TESTS}


class Rehearse(unittest.TestCase):
    def run_case(self, workflow, cfg=CONFIG, files=()):
        files = {**READY, **dict(files)}
        with tempfile.TemporaryDirectory() as d:
            w = Path(d) / ".github/workflows"; w.mkdir(parents=True)
            (w / "release.yml").write_text(workflow)
            for name, text in dict(files).items(): (Path(d) / name).write_text(text)
            subprocess.run(["git", "init", "-q", d], check=True)
            rows, bad = rehearse.check(d, cfg)
            return {title: got for title, _, _, got, _ in rows}, "\n".join(bad)

    def test_a_failed_stage_stops_every_tag(self):
        rows, _ = self.run_case(GOOD)
        self.assertEqual([rows["v1.2.3-rc.1 with a failed stage"], rows["v1.2.3 with a failed stage"]], [[], []])
        leaky = GOOD.replace("needs: channel\n    if: needs.channel.outputs.release == 'true'", "needs: channel\n    if: always() && startsWith(github.ref, 'refs/tags/v')")
        _, bad = self.run_case(leaky)
        self.assertIn("v1.2.3-rc.1 with a failed stage: still reached pre-release", bad)
        _, bad = self.run_case(GOOD.replace("uses: blaineam/ark/release@main", "uses: blaineam/ark/release@main\n        with: { stages: 'false' }"))
        self.assertIn("nothing waits for the stages", bad)

    def test_a_stage_inside_the_release_must_hold_it_back(self):
        inside = {".release.json": json.dumps({"stages": {**STAGES, "unit": [{"inside": "release/tests"}]}})}
        good = GOOD.replace("  publish:\n    needs: channel", "  tests: { needs: channel, runs-on: ubuntu-latest, steps: [] }\n  publish:\n    needs: [channel, tests]")
        rows, bad = self.run_case(good, files=inside)
        self.assertEqual((bad, rows["v1.2.3 with release/tests failed"]), ("", []))
        _, bad = self.run_case(good.replace("needs: [channel, tests]", "needs: channel"), files=inside)
        self.assertIn("v1.2.3-rc.1 with release/tests failed: still reached pre-release", bad)

    def test_the_stages_must_be_real(self):
        def why(stages, tests=TESTS): return self.run_case(GOOD, files={".release.json": json.dumps({"stages": stages}), ".github/workflows/tests.yml": tests})[1]
        self.assertIn("says nothing about e2e", why({k: v for k, v in STAGES.items() if k != "e2e"}))
        self.assertIn("there is no workflow gone.yml", why({**STAGES, "qa": [{"workflow": "gone.yml"}]}))
        self.assertIn("no job in tests.yml is called unit*", why({**STAGES, "unit": [{"workflow": "tests.yml", "jobs": "unit*"}]}))
        self.assertIn("doesn't say Full run", why(STAGES, TESTS.replace("Full run", "All")))
        self.assertIn("has no scope input", why(STAGES, TESTS.replace("scope: {", "what: {")))
        self.assertIn("can't be started for a tag", why(STAGES, TESTS.replace(", workflow_dispatch: { inputs: { scope: { default: changed } } }", "")))

    def test_a_workflow_that_follows_the_rule_passes(self):
        rows, bad = self.run_case(GOOD)
        self.assertEqual(bad, "")
        self.assertEqual(rows["v1.2.3-rc.1"], ["pre-release"])
        self.assertEqual(rows["v1.2.3"], ["release", "store"])
        self.assertEqual(rows["v1.2.3-rc1"], [])
        self.assertEqual(rows["main by hand"], [])

    def test_catches_an_rc_that_reaches_the_store(self):
        _, bad = self.run_case(GOOD.replace("if: needs.channel.outputs.production == 'true'", "if: needs.channel.outputs.release == 'true'"))
        self.assertIn("v1.2.3-rc.1: a tester tag reached store", bad)

    def test_catches_a_plain_tag_that_misses_a_place(self):
        _, bad = self.run_case(GOOD.replace("if: needs.channel.outputs.production == 'true'", "if: false"))
        self.assertIn("v1.2.3: everyone doesn't get store", bad)

    def test_catches_a_place_nobody_named(self):
        _, bad = self.run_case(GOOD + "      - run: curl -X POST https://example.com/hook\n")
        self.assertIn("sent somewhere the config doesn't name", bad)

    def test_catches_a_mistyped_tag_that_ships(self):
        _, bad = self.run_case("on: { push: { tags: ['v*'] } }\njobs:\n  a:\n    runs-on: ubuntu-latest\n    steps:\n      - run: gh release create \"$GITHUB_REF_NAME\"\n")
        self.assertIn("v1.2.3-rc1: a mistyped tag reached release", bad)
        self.assertIn("v1.2.3-rc.1: a tester tag reached release", bad)

    def test_the_shared_pipeline_is_what_a_release_waits_for(self):
        pipeline = """
run-name: "${{ inputs.scope == 'full' && 'Full run' || 'Changed parts' }} ${{ github.ref_name }}"
on: { push: { branches: [main] }, workflow_dispatch: { inputs: { scope: { default: changed } } } }
jobs: { app: { uses: "blaineam/ark/.github/workflows/not-here.yml@0123abc" } }
"""
        says = {"builds": {"app": {}}, "lint": [{"name": "strings"}], "unit": [{"name": "app"}], "qa": [{"name": "app"}], "e2e": [{"name": "app"}], "cross-device": "one device"}
        files = {".release.json": json.dumps({"stages": "pipeline"}), ".github/pipeline.json": json.dumps(says), ".github/workflows/pipeline.yml": pipeline}
        rows, bad = self.run_case(GOOD, files=files)
        self.assertEqual(bad, "")
        self.assertEqual(rows["v1.2.3 with a failed stage"], [])
        self.assertIn("qa", self.run_case(GOOD, files={**files, ".github/pipeline.json": json.dumps({**says, "qa": []})})[1])

    def test_a_shared_workflow_from_another_ark_commit(self):
        shared = "\n  shots:\n    uses: blaineam/ark/.github/workflows/not-here.yml@0123abc\n"
        self.assertEqual(self.run_case(GOOD + shared)[1], "")
        self.assertIn("not-here.yml", self.run_case(GOOD + shared + "    secrets: inherit\n")[1])

    def test_a_script_cannot_slip_past_the_stand_ins(self):
        """A step that only starts a script of ours is played too, and what that script starts gets the stand-ins."""
        _, bad = self.run_case(GOOD + "      - run: python3 tell.py\n", files={"tell.py": "import subprocess\nsubprocess.run(['gh', 'api', '-X', 'POST', '/x'], check=True)  # not gh api in one string\nimport urllib.request\n"})
        self.assertIn("gh api -X POST /x", bad)

    def test_a_step_that_stops_the_run_stops_it(self):
        guard = GOOD.replace("      - run: node store.mjs submit", "      - run: echo no; exit 1\n      - run: node store.mjs submit")
        _, bad = self.run_case(guard)
        self.assertIn("v1.2.3: everyone doesn't get store", bad)


class Tags(unittest.TestCase):
    def test_github_tag_patterns(self):
        for pattern, tag, hit in [("v*", "v1.2.3", True), ("v*", "android-v1.2.3", False), ("v[0-9]+.[0-9]+.[0-9]+", "v1.2.3", True),
                                  ("v[0-9]+.[0-9]+.[0-9]+", "v1.2.3-rc.1", False), ("v[0-9]+.[0-9]+.[0-9]+-rc.[0-9]+", "v1.20.3-rc.12", True)]:
            self.assertEqual(rehearse.tag_glob(pattern, tag), hit, (pattern, tag))


class Expressions(unittest.TestCase):
    CTX = {"github": {"ref": "refs/tags/v1", "event_name": "push"}, "needs": {"a": {"result": "success", "outputs": {"x": "true"}}}, "inputs": {}}

    def test_values(self):
        for text, want in [("github.event_name == 'push' && 'yes' || 'no'", "yes"), ("startsWith(github.ref, 'refs/tags/')", True),
                           ("needs.a.outputs.missing", None), ("!contains(github.ref, '-rc')", True), ("format('{0}-{1}', 'a', 'b')", "a-b")]:
            self.assertEqual(evaluate(text, self.CTX)[0], want, text)

    def test_a_job_is_skipped_after_a_failure_unless_it_says_otherwise(self):
        self.assertFalse(condition("needs.a.outputs.x == 'true'", self.CTX, "failure"))
        self.assertTrue(condition("always() && needs.a.outputs.x == 'true'", self.CTX, "failure"))
        self.assertTrue(condition(None, self.CTX, "success"))


if __name__ == "__main__":
    unittest.main()
