// Hopps 🐰 — branding: a keen-eared bunny who hears everything said about your apps.

const isTTY = process.stdout.isTTY;
const E = (n) => (s) => (isTTY ? `\x1b[${n}m${s}\x1b[0m` : `${s}`);
export const c = {
  bold: E(1), dim: E(2), italic: E(3),
  red: E(31), green: E(32), yellow: E(33), blue: E(34),
  magenta: E(35), cyan: E(36), gray: E(90),
  // Hopps palette: meadow green + carrot orange.
  meadow: E('38;5;114'), carrot: E('38;5;208'), sky: E('38;5;117'),
};

export function mascot() {
  const { meadow, carrot, gray, bold, dim } = c;
  return [
    '',
    gray('       (\\(\\'),
    gray('       ( -.-)   ') + carrot(bold('H O P P S')),
    gray('       o_(") (") ') + meadow('ears up on every store, review & inbox'),
    gray('                 ') + dim('"you can\'t manage what you don\'t measure"'),
    '',
  ].join('\n');
}

export const tag = c.carrot(c.bold('🐰 hopps'));
export const ok = (s) => console.log(`${c.green('✓')} ${s}`);
export const info = (s) => console.log(`${c.sky('▸')} ${s}`);
export const warn = (s) => console.log(`${c.yellow('⚠')} ${s}`);
export const err = (s) => console.error(`${c.red('✗')} ${s}`);
export const step = (s) => console.log(`\n${c.carrot('▶')} ${c.bold(s)}`);

// Timestamped log line for the daemon (stdout → launchd log file).
export function log(scope, msg) {
  console.log(`${new Date().toISOString()} [${scope}] ${msg}`);
}
