// Soren 🦉 — branding: the watchful owl + a tiny ANSI palette.
// "Nothing gets past the night watch." A wise, quiet guardian who runs your
// test suites and lets nothing regress past him. The QA counterpart to Rocket.

const isTTY = process.stdout.isTTY;
const E = (n) => (s) => (isTTY ? `\x1b[${n}m${s}\x1b[0m` : `${s}`);
export const c = {
  bold: E(1), dim: E(2), italic: E(3),
  red: E(31), green: E(32), yellow: E(33), blue: E(34),
  magenta: E(35), cyan: E(36), gray: E(90),
  // Soren the owl palette: warm plumage + moonlit night + amber eyes.
  plume: E('38;5;180'), night: E('38;5;68'), moss: E('38;5;108'), amber: E('38;5;214'),
};

// The night watch. Banner shown on `soren` / `soren doctor`.
export function mascot() {
  const { plume, night, amber, gray, bold, dim } = c;
  return [
    '',
    gray('        ,___,'),
    gray('       (') + amber('O') + gray(',') + amber('O') + gray(')     ') + plume(bold('S O R E N')),
    gray('       /)_)|      ') + night('runs your suites · guards your releases'),
    gray('        " "       ') + dim('"nothing gets past the night watch"'),
    night('       hoo. hoo.   🦉'),
    '',
  ].join('\n');
}

export const tag = c.plume(c.bold('🦉 soren'));
export const ok = (s) => console.log(`${c.green('✓')} ${s}`);
export const info = (s) => console.log(`${c.night('▸')} ${s}`);
export const warn = (s) => console.log(`${c.yellow('⚠')} ${s}`);
export const err = (s) => console.error(`${c.red('✗')} ${s}`);
export const step = (s) => console.log(`\n${c.plume('▶')} ${c.bold(s)}`);
export const skip = (s) => console.log(`${c.gray('◦')} ${c.dim(s)}`);
export const quip = (s) => console.log(c.dim(c.italic(`   🦉 ${s}`)));

// A few Soren-isms sprinkled into the flow. Wise, watchful, a little smug.
export const quips = {
  start: ['eyes open. let\'s have a look.', 'the watch begins. talons out.', 'nothing gets past me. we\'ll see about that.'],
  run: ['swiveling my head 270°. checking everything.', 'perched and patient. running the suites.', 'i see in the dark. and in your test output.'],
  pass: ['all quiet on the perch. clean sweep.', 'not a mouse stirred. green across the board.', 'the night watch is satisfied. carry on.'],
  fail: ['a regression scurried past. i caught it.', 'something moved in the dark. red on the board.', 'talons down. a suite went red — go look.'],
  doctor: ['peering at your toolchain with keen eyes.', 'a wise owl checks its tools before the hunt.'],
  done: ['back to my branch. wake me for the next tag.', 'hoo. hoo. we\'re done here.', 'the watch holds. good night.'],
};
// Deterministic-ish pick that still drifts over time (same trick Rocket uses).
export const pick = (arr) => arr[Math.floor(Math.abs(Math.sin(Date.now() / 9973)) * arr.length) % arr.length];
