// Asking for a secret without echoing it.
import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';

export async function askSecret(question, { input = process.stdin, output = process.stdout } = {}) {
  if (!input.isTTY) throw new Error('cannot hide input here (not a terminal): set the environment variable instead');
  output.write(`${question} `);
  const silent = new Writable({ write(_chunk, _enc, done) { done(); } });
  const rl = createInterface({ input, output: silent, terminal: true });
  try { return (await rl.question('')).trim(); }
  finally { rl.close(); output.write('\n'); }
}
