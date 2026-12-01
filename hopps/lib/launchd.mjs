// The Mac LaunchAgent that keeps the daemon running. `hopps install` and `uninstall` also look for
// any OTHER agent that runs this daemon (one installed under a different label), recognized by what it
// runs rather than by name, so two daemons never end up side by side.
import { readdir, readFile, rm } from 'node:fs/promises';
import { join, basename } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

export const LABEL = 'dev.ark.hopps';

const unxml = (s) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');

// { label, args } from an XML plist; null when it has no Label or ProgramArguments.
export function parseAgent(text) {
  const label = /<key>Label<\/key>\s*<string>([^<]+)<\/string>/.exec(text)?.[1];
  const array = /<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/.exec(text)?.[1];
  if (!label || !array) return null;
  return { label: unxml(label), args: [...array.matchAll(/<string>([^<]*)<\/string>/g)].map((m) => unxml(m[1])) };
}

// Does this agent run `hopps.mjs serve` (or the bin/hopps wrapper)?
export const runsHopps = (args) => args.some((a, i) => ['hopps.mjs', 'hopps'].includes(basename(a)) && args[i + 1] === 'serve');

// Every agent in `dir` that runs the daemon: [{ label, path }].
export async function hoppsAgents(dir) {
  const out = [];
  for (const f of (await readdir(dir).catch(() => [])).filter((x) => x.endsWith('.plist')).sort()) {
    const path = join(dir, f);
    const agent = parseAgent(await readFile(path, 'utf8').catch(() => ''));
    if (agent && runsHopps(agent.args)) out.push({ label: agent.label, path });
  }
  return out;
}

const pexec = promisify(execFile);

// Unload each agent and delete its plist (a plist left behind loads again at the next login). Throws,
// leaving the plist, if launchd still has the agent loaded afterwards. `run` is swapped out by tests.
export async function removeAgents(agents, { uid, run = pexec }) {
  for (const a of agents) {
    const target = `gui/${uid}/${a.label}`;
    await run('launchctl', ['bootout', target]).catch(() => {});
    for (let i = 0; ; i++) {
      if (!(await run('launchctl', ['print', target]).then(() => true, () => false))) break;
      if (i >= 20) throw new Error(`LaunchAgent ${a.label} is still loaded: run "launchctl bootout ${target}", then try again`);
      await new Promise((r) => setTimeout(r, 500));
    }
    await rm(a.path, { force: true });
  }
}
