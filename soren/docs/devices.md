# Tests that need several devices

One suite, one command, wherever it runs:

```sh
soren run MyApp e2e                 # the whole suite on this machine (or its test guest)
soren ci  MyApp e2e --shard 2/3     # one of three even shares, for example one GitHub job each
```

Where a device lives is a setting of the machine, never a second set of tests. The harness talks to every device through the
same local addresses: `adb` for an Android emulator, loopback ports for a relay or a TURN server, files for a simulator or a
Mac app. Whether the emulator runs here, on a server at home or in another GitHub job only changes who forwards the ports.

## Sharing a suite out

```js
// soren.config.mjs
e2e: {
  type: 'cmd', cmd: 'node', args: ['Scripts/e2e.mjs'],
  split: {
    env: 'E2E_STEPS',                 // the variable that tells the harness which steps to run
    always: 'circle',                 // what every share needs first
    pieces: { 'friends,profile': 5, 'post,react,comment': 14, call: 18 },   // steps that build on each other, and minutes
  },
},
ui: { type: 'xcodebuild-test', …, split: { arg: '-only-testing:', pieces: { 'MyUITests/Feed': 6, 'MyUITests/Chat': 5 } } },
```

- `--shard K/N` (or `SOREN_SHARD`) runs share K of N. Every machine works the shares out the same way, longest piece first.
- Without it the suite runs whole, so a Mac with one test guest needs no other configuration.
- `soren pull` joins the shares again. The suite passes only when every share is there and passed.
- A suite without `split` runs whole in share 1 and is skipped by the others.
- Test that every step of the harness is in a piece. A step in no piece would stop running where the suite is shared out.

## Two machines on GitHub

A GitHub Mac can't run an Android emulator, and GitHub's machines can't reach each other. The `peer` action in this repository joins
two jobs of one run:

```yaml
permissions: { contents: read, actions: read }
jobs:
  phone:                              # Linux with KVM
    runs-on: ubuntu-latest
    steps:
      - uses: <owner>/<tools repo>/.github/actions/peer@<full commit sha>
        with: { role: open, name: phone, token: '${{ github.token }}' }
      - run: ./boot-emulator.sh       # on console port 5584, so adb's own scan finds it on the other side too
      - run: '"$PEER" hold phone'     # stay until the other job is done
      - if: always()
        run: '"$PEER" log phone'
  fleet:                              # the Mac: simulator, Mac app, harness
    runs-on: xcode-27
    steps:
      - uses: <owner>/<tools repo>/.github/actions/peer@<full commit sha>
        with: { role: join, name: phone, token: '${{ github.token }}', ports: '5584 5585' }
      - run: '"$PEER" ssh phone "cat ~/.android/adbkey" > ~/.android/adbkey'   # an emulator trusts the key it started with
      - run: node ../_shared/soren/soren.mjs ci MyApp e2e
      - if: always()
        run: '"$PEER" done phone || true'
```

How it works, and why it is safe in a public repository:

- Each job makes a key of its own for this run. What they exchange, as artifacts anyone may read, is public keys and an address.
  Only the jobs of the run can write them.
- The door is an SSH server on the open side's loopback that lets in exactly one key. [dumbpipe](https://github.com/n0-computer/dumbpipe)
  carries it between the machines: straight where their networks allow it, through a public relay otherwise, encrypted either way.
- No secrets, accounts or paid services. The job needs `actions: read`, to see the other job's artifact.
- One connection carries all ports. If it drops it is made again, and `peer.sh log` shows when: read that before believing a red.

Accounts and keys of the app under test are made inside the run as well. Never put a real one in a fixture.
