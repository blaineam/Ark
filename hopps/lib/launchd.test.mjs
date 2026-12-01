// LaunchAgent upkeep: an agent that already runs the daemon under another label is found by what it
// runs, unloaded and removed. launchctl is a fake.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LABEL, hoppsAgents, removeAgents, parseAgent, runsHopps } from './launchd.mjs';

const plist = (label, args) => `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
  <key>Label</key><string>${label}</string>
  <key>ProgramArguments</key><array>
    ${args.map((a) => `<string>${a}</string>`).join('\n    ')}
  </array>
</dict></plist>
`;

test('an agent is recognized by running the daemon, whatever its label or checkout path', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hopps-agents-'));
  writeFileSync(join(dir, 'org.example.old.plist'), plist('org.example.old', ['/usr/local/bin/node', '--no-warnings', '/old &amp; moved/hopps/hopps.mjs', 'serve']));
  writeFileSync(join(dir, `${LABEL}.plist`), plist(LABEL, ['/usr/local/bin/node', '/x/hopps/hopps.mjs', 'serve']));
  writeFileSync(join(dir, 'org.example.report.plist'), plist('org.example.report', ['/usr/local/bin/node', '/x/hopps/hopps.mjs', 'report']));
  writeFileSync(join(dir, 'org.example.other.plist'), plist('org.example.other', ['/usr/local/bin/other', 'serve']));
  writeFileSync(join(dir, 'org.example.binary.plist'), 'bplist00');
  assert.deepEqual((await hoppsAgents(dir)).map((a) => a.label).sort(), [LABEL, 'org.example.old']);
  assert.deepEqual(await hoppsAgents(join(dir, 'missing')), []);
  assert.equal(parseAgent('<plist/>'), null);
  assert.equal(runsHopps(['/x/bin/hopps', 'serve']), true);
});

test('removing unloads each agent and deletes its plist; one that stays loaded is reported', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hopps-agents-'));
  const path = join(dir, 'org.example.old.plist');
  writeFileSync(path, plist('org.example.old', ['node', 'hopps.mjs', 'serve']));
  const calls = [];
  const run = async (cmd, args) => { calls.push([cmd, ...args].join(' ')); if (args[0] === 'print') throw new Error('not loaded'); };
  await removeAgents(await hoppsAgents(dir), { uid: 501, run });
  assert.deepEqual(calls, ['launchctl bootout gui/501/org.example.old', 'launchctl print gui/501/org.example.old']);
  assert.equal(existsSync(path), false);
});
