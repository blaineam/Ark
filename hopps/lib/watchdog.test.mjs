import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

test('a wedged main thread is recorded and killed so launchd can restart it', async () => {
  const home = mkdtempSync(join(tmpdir(), 'hopps-wd-'));
  const mod = fileURLToPath(new URL('./watchdog.mjs', import.meta.url));
  const code = `import(${JSON.stringify(mod)}).then(m => { m.startWatchdog({ staleMs: 1500 }); setTimeout(() => { for (;;) {} }, 200); });`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', code], { env: { ...process.env, HOPPS_HOME: home }, stdio: 'ignore' });
  const sig = await new Promise((res) => child.on('exit', (c, s) => res(s)));
  assert.equal(sig, 'SIGKILL');
  const f = readdirSync(home).find((n) => n.startsWith('hang-'));
  assert.ok(f, 'wrote a hang report');
  assert.match(readFileSync(join(home, f), 'utf8'), /main thread silent/);
});
