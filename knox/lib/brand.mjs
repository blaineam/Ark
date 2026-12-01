// Knox 🦊 — branding: the watchful-fox mascot + a tiny ANSI palette.
// "The henhouse sleeps easy when the fox works for the farmer."
// A clever, watchful fox who audits your code so an attacker can't.

const isTTY = process.stdout.isTTY;
const E = (n) => (s) => (isTTY ? `\x1b[${n}m${s}\x1b[0m` : `${s}`);
export const c = {
  bold: E(1), dim: E(2), italic: E(3),
  red: E(31), green: E(32), yellow: E(33), blue: E(34),
  magenta: E(35), cyan: E(36), gray: E(90),
  // Knox fox palette: burnt-orange fur + slate + a warning amber.
  fox: E('38;5;208'), slate: E('38;5;66'), amber: E('38;5;214'), moss: E('38;5;108'),
};

// The watchful fox. Banner shown on `knox` / `knox doctor`.
export function mascot() {
  const { fox, slate, gray, bold, dim, moss } = c;
  return [
    '',
    fox('        /\\   /\\'),
    fox('       /  \\_/  \\      ') + bold(fox('K N O X')),
    fox('      ( ') + bold('o') + fox('   ') + bold('o') + fox(' )     ') + slate('a watchful fox guarding your code'),
    fox('       \\  ') + gray('>') + fox('  /      ') + dim('"the fox guards the henhouse — for the farmer"'),
    fox('        \\___/'),
    slate('        /   \\        ') + moss('🦊 security audits, on command'),
    slate('       ')+fox('"')+slate('     ')+fox('"'),
    '',
  ].join('\n');
}

// A compact one-line fox for report headers / prompts.
export const tag = c.fox(c.bold('🦊 knox'));
export const ok = (s) => console.log(`${c.green('✓')} ${s}`);
export const info = (s) => console.log(`${c.slate('▸')} ${s}`);
export const warn = (s) => console.log(`${c.yellow('⚠')} ${s}`);
export const err = (s) => console.error(`${c.red('✗')} ${s}`);
export const step = (s) => console.log(`\n${c.fox('▶')} ${c.bold(s)}`);
export const quip = (s) => console.log(c.dim(c.italic(`   🦊 ${s}`)));

// Severity → paint. Mirrors the audit schema's crit/high/med/low/info.
export const sevColor = {
  crit: (s) => c.bold(c.red(s)),
  high: (s) => c.red(s),
  med: (s) => c.amber(s),
  low: (s) => c.yellow(s),
  info: (s) => c.slate(s),
};
export const paintSev = (sev) => (sevColor[sev] || ((s) => s))(sev.toUpperCase());

// A few Knox-isms sprinkled into the flow. Clever, watchful, a little smug.
export const quips = {
  start: ['sniffin\' the perimeter. hold my tail.', 'let\'s see what the henhouse is hiding.', 'quiet paws, sharp eyes.'],
  scan: ['readin\' every line so an attacker doesn\'t have to.', 'a fox reads the whole coop, not just the door.', 'following the tracks to where they lead.'],
  clean: ['no fox got in this time. stay sharp.', 'coop\'s locked. for now.', 'nothin\' loose tonight — but I\'ll be back.'],
  found: ['found a hole in the fence. mark it.', 'there\'s the gap a clever one would use.', 'gotcha. that\'s how they\'d get in.'],
  done: ['audit\'s done. sleep light, patch quick.', 'tracks logged, report\'s warm.', 'that\'s the sweep. don\'t get comfortable.'],
};
// Deterministic-ish pick so a single run reads consistently (mirrors Rocket).
export const pick = (arr) => arr[Math.floor(Math.abs(Math.sin(Date.now() / 9973)) * arr.length) % arr.length];
