// One suite over several machines, or one after another on a single one: the same suite either way, and where it runs is a
// setting. A suite names its pieces and roughly how long each takes; SOREN_SHARD=2/3 (or `--shard 2/3`) runs the second of
// three even shares. Without it the suite runs whole.
//
//   e2e: { type: 'cmd', …, split: { env: 'E2E_STEPS', pieces: { 'friends,circle': 6, calls: 12, media: 9 } } }
//
// `env`   the variable that tells the suite which pieces to run (joined with commas, in the order written here), or
// `arg`   a prefix that turns each piece into arguments of its own ('-only-testing:'; a piece may list several with commas).
// `always` what every share needs before its own pieces ('circle'), so each can stand alone.
// `soren pull` puts the shares together again and passes the suite only when every share is there and passed.

export function parseShard(text) {
  if (text == null || text === '') return null;
  const m = /^(\d+)\/(\d+)$/.exec(String(text).trim());
  const [index, of] = m ? [Number(m[1]), Number(m[2])] : [0, 0];
  if (!m || of < 1 || index < 1 || index > of) throw new Error(`--shard wants K/N with 1 <= K <= N, not "${text}"`);
  return { index, of };
}

/// The pieces in `of` shares of about the same length. Longest first into the emptiest share, so every machine that is
/// asked works out the same shares by itself.
export function shares(pieces, of) {
  const names = Object.keys(pieces);
  const bins = Array.from({ length: of }, () => ({ minutes: 0, names: [] }));
  const cost = (n) => (Number(pieces[n]) > 0 ? Number(pieces[n]) : 1);
  for (const n of [...names].sort((a, b) => cost(b) - cost(a) || names.indexOf(a) - names.indexOf(b))) {
    const bin = bins.reduce((best, b) => (b.minutes < best.minutes ? b : best));
    bin.minutes += cost(n);
    bin.names.push(n);
  }
  for (const b of bins) b.names.sort((a, c) => names.indexOf(a) - names.indexOf(c));
  return bins;
}

/// The suite as this machine should run it. A suite without `split` belongs to the first share and is skipped by the others.
export function sharded(suite, shard) {
  if (!shard || shard.of === 1) return { suite };
  const { env, arg, pieces, always } = suite.split || {};
  if (!pieces || !Object.keys(pieces).length) {
    return shard.index === 1 ? { suite } : { skip: `can't be split, runs whole in share 1 of ${shard.of}` };
  }
  if (!env === !arg) throw new Error(`${suite.name}: \`split\` needs either \`env\` or \`arg\``);
  const mine = shares(pieces, shard.of)[shard.index - 1].names;
  // Fewer pieces than machines: this one has nothing to do, and says so rather than running everything.
  if (!mine.length) return { empty: true, shard: { ...shard, pieces: [] } };
  const list = [...new Set([...(always ? always.split(',') : []), ...mine.flatMap((p) => p.split(','))])];
  const next = env ? { ...suite, env: { ...suite.env, [env]: list.join(',') } }
    : { ...suite, [suite.type === 'xcodebuild-test' ? 'extraArgs' : 'args']: [...(suite.type === 'xcodebuild-test' ? suite.extraArgs : suite.args) || [], ...list.map((x) => arg + x)] };
  return { suite: next, shard: { ...shard, pieces: list } };
}
