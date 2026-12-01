// Rocket 🦝 — branding: the trash-panda mascot + a tiny ANSI palette.
// "Ain't no thing like me, except me." A wisecracking raccoon who ships your apps.

const isTTY = process.stdout.isTTY;
const E = (n) => (s) => (isTTY ? `\x1b[${n}m${s}\x1b[0m` : `${s}`);
export const c = {
  bold: E(1), dim: E(2), italic: E(3),
  red: E(31), green: E(32), yellow: E(33), blue: E(34),
  magenta: E(35), cyan: E(36), gray: E(90),
  // Rocket Raccoon palette: rusty orange + steel.
  rust: E('38;5;173'), steel: E('38;5;110'), leaf: E('38;5;150'),
};

// The little guy. Banner shown on `rocket` / `rocket setup`.
export function mascot() {
  const { rust, steel, gray, bold, dim } = c;
  return [
    '',
    gray('        .-"      "-.'),
    gray('       /            \\'),
    gray('      |  ') + bold('o') + gray('  __  ') + bold('o') + gray('  |   ') + rust(bold('R O C K E T')),
    gray('      |     ') + rust('▼') + gray('     |   ') + steel('ships your apps to the App Store'),
    gray('       \\   ') + dim('\\___/') + gray('   /    ') + dim('"ain\'t no tool like me, except me"'),
    gray('        \'-.,___,.-\''),
    steel('       /||     ||\\      🦝'),
    '',
  ].join('\n');
}

export const tag = c.rust(c.bold('🦝 rocket'));
export const ok = (s) => console.log(`${c.green('✓')} ${s}`);
export const info = (s) => console.log(`${c.steel('▸')} ${s}`);
export const warn = (s) => console.log(`${c.yellow('⚠')} ${s}`);
export const err = (s) => console.error(`${c.red('✗')} ${s}`);
export const step = (s) => console.log(`\n${c.rust('▶')} ${c.bold(s)}`);
export const quip = (s) => console.log(c.dim(c.italic(`   🦝 ${s}`)));

// A few Rocket-isms sprinkled into the flow.
export const quips = {
  start: ['boosters lit. hold onto somethin\'.', 'let\'s blow this popsicle stand.', 'flark it, we\'re shippin\'.'],
  build: ['compilin\'. this is the boring part.', 'I could build this in my sleep. probably am.'],
  shots: ['say cheese. or don\'t. I\'m a raccoon, I can\'t read your face.', 'framin\' your pixels real pretty.'],
  meta: ['copy-pastin\' your words. you\'re welcome.', 'keepin\' your story straight.'],
  done: ['boom. another one in orbit.', 'we did it. mostly me. but we.', 'tell Groot I said hi.'],
};
export const pick = (arr) => arr[Math.floor(Math.abs(Math.sin(Date.now() / 9973)) * arr.length) % arr.length];
