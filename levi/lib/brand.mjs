// Levi 🐆 — branding: the lynx-eyed localizer + a tiny ANSI palette.
// "Nothing gets lost in translation on my watch." A sharp-eyed lynx who reads
// every string in eight languages and notices the one that's missing. The
// localization counterpart to Rocket, Soren, Knox and Monkr.
//
// (There is no lynx emoji; 🐆 is the closest wild cat the standard offers.
// Squint — the ear tufts are implied.)

const isTTY = process.stdout.isTTY;
const E = (n) => (s) => (isTTY ? `\x1b[${n}m${s}\x1b[0m` : `${s}`);
export const c = {
  bold: E(1), dim: E(2), italic: E(3),
  red: E(31), green: E(32), yellow: E(33), blue: E(34),
  magenta: E(35), cyan: E(36), gray: E(90),
  // Levi the lynx palette: tawny fur + frost eyes + pine forest.
  tawny: E('38;5;179'), frost: E('38;5;152'), pine: E('38;5;108'),
};

// The keen-eyed one. Banner shown on `levi` / `levi setup` / `levi doctor`.
export function mascot() {
  const { tawny, frost, pine, gray, bold, dim } = c;
  return [
    '',
    tawny('        ^,          ,^'),
    tawny('       /  \\.-""""-./  \\     ') + bold(tawny('L E V I')),
    tawny('       \\  ') + bold('o') + tawny('        ') + bold('o') + tawny('  /     ') + frost('translates your apps into the Big 8'),
    tawny('        |    ') + gray('\\__/') + tawny('    |     ') + dim('"nothing gets lost in translation on my watch"'),
    tawny('         \\__,----,__/'),
    frost('           /|    |\\        ') + pine('🐆 lynx-eyed · eight languages, one command'),
    '',
  ].join('\n');
}

export const tag = c.tawny(c.bold('🐆 levi'));
export const ok = (s) => console.log(`${c.green('✓')} ${s}`);
export const info = (s) => console.log(`${c.frost('▸')} ${s}`);
export const warn = (s) => console.log(`${c.yellow('⚠')} ${s}`);
export const err = (s) => console.error(`${c.red('✗')} ${s}`);
export const step = (s) => console.log(`\n${c.tawny('▶')} ${c.bold(s)}`);
export const skip = (s) => console.log(`${c.gray('◦')} ${c.dim(s)}`);
export const quip = (s) => console.log(c.dim(c.italic(`   🐆 ${s}`)));

// A few Levi-isms sprinkled into the flow. Precise, multilingual, quietly smug.
export const quips = {
  start: ['acht Sprachen, kein Problem.', 'on y va — dans les huit langues.', 'sharpening my eyes. and my umlauts.'],
  translate: ['conjugating at the speed of sight.', 'juggling glyphs. dropping none.', '八つの言語で考え中。'],
  clean: ['todo al día. nada perdido.', 'every string accounted for. naturally.', 'tutto tradotto. as expected.'],
  found: ['a gap. i can see it from here.', 'untranslated strings can\'t hide from a lynx.', 'something\'s missing. it always is.'],
  done: ['c\'est fini — review before you ship.', 'fertig. the humans check my work now.', 'done. speak freely — in all eight.'],
};
// Deterministic-ish pick so a single run reads consistently (mirrors Rocket).
export const pick = (arr) => arr[Math.floor(Math.abs(Math.sin(Date.now() / 9973)) * arr.length) % arr.length];
