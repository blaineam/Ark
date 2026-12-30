#!/usr/bin/env node
// Cut a release: work out the number, write it into the project, tag it and start the pipelines at the tag.
//
//   cut.mjs rc                      the next version's next rc: v1.4.0-rc.2
//   cut.mjs release                 the next version, for everyone
//   cut.mjs release --version 2.0.0 the number you say
//   ... --dry-run                   say what would happen, change nothing
//   ... --prefix android-v          another of the repository's products
//
// When .release.json says "together": ["v", "android-v"], these carry one version: --prefix all cuts them side by side, and
// one cut alone takes the number the others already have.
//
// The number comes from the changelog (fix → patch, new → minor, breaking → major) and is never below what the project's
// files already say. .release.json's "workflows" lists the pipelines: a tag pushed with a run's own token starts none by
// itself, so they are started here, at the tag. They still wait for every stage to pass.
import { appendFileSync, existsSync, realpathSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { channelOf, compareVersions } from './channel.mjs';
import { readConfig } from './config.mjs';
import { check } from './store-text.mjs';
import { currentVersion, main as version, writeVersion } from './version.mjs';

/** The tag to cut. `tags` are all of the repository's tags. */
export function pick({ kind, prefix, tags, next, files = null, asked = '', rc = 1 }) {
  if (!['rc', 'release'].includes(kind)) throw new Error('say rc or release');
  const mine = tags.flatMap((t) => { try { const c = channelOf(`refs/tags/${t}`, { prefix }); return [c]; } catch { return []; } });
  const core = asked || (files && compareVersions(files, next) > 0 ? files : next);
  channelOf(`refs/tags/${prefix}${core}`, { prefix });            // refuses anything but X.Y.Z
  if (/-/.test(core)) throw new Error(`"${core}": give X.Y.Z, the rc number is added for you`);
  if (mine.some((c) => c.channel === 'production' && c.core === core)) throw new Error(`${prefix}${core} is already out. The next one needs a higher number.`);
  if (kind === 'release') return { core, tag: `${prefix}${core}`, n: 0 };
  const n = Math.max(rc - 1, ...mine.filter((c) => c.core === core && c.pre === 'rc').map((c) => c.n)) + 1;
  return { core, tag: `${prefix}${core}-rc.${n}`, n };
}

function run(cmd, args, { quiet } = {}) {
  const r = spawnSync(cmd, args, { encoding: 'utf8' });
  if (r.status !== 0 && !quiet) throw new Error(`${cmd} ${args.slice(0, 3).join(' ')}: ${(r.stderr || r.stdout || '').trim().slice(-400)}`);
  return (r.stdout || '').trim();
}

export function main(argv, env = process.env) {
  const a = { prefix: undefined, version: '' }; let kind = '';
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--dry-run') a.dry = true;
    else if (['--prefix', '--version', '--branch'].includes(argv[i])) a[argv[i].slice(2)] = argv[++i] ?? '';
    else kind = argv[i];
  }
  const branch = a.branch || 'main';
  if (env.GITHUB_REF && env.GITHUB_REF !== `refs/heads/${branch}`) throw new Error(`cut releases from ${branch} only: a tag ships whatever its branch holds`);
  const base = readConfig('.'), family = base.together ?? [];
  const wanted = a.prefix === 'all' ? family : [a.prefix || base.tagPrefix];
  if (!wanted.length) throw new Error('.release.json has no "together", so there is no "all"');
  const products = wanted.map((prefix) => ({ prefix, cfg: readConfig('.', prefix) }));
  const here = run('git', ['tag', '--points-at', 'HEAD']).split('\n');
  for (const p of products) {
    p.specs = p.cfg.versions ?? [];
    p.tags = run('git', ['tag', '--list', `${p.prefix}*`]).split('\n').filter(Boolean);
    const out = here.find((t) => { try { return channelOf(`refs/tags/${t}`, { prefix: p.prefix }).channel === 'production'; } catch { return false; } });
    if (out) throw new Error(`this very commit is already out as ${out}`);
    p.next = version(['next', '--prefix', p.prefix]);
    p.files = p.specs.length ? currentVersion('.', p.specs) : null;
    p.starts = (p.cfg.workflows ?? []).map((w) => (typeof w === 'string' ? { workflow: w } : w));      // or { workflow, inputs }
    p.flows = p.starts.map((w) => w.workflow);
    if (!p.flows.length) throw new Error(`.release.json names no "workflows" to start at a ${p.prefix} tag`);
    for (const w of p.flows) if (!existsSync(`.github/workflows/${w}`)) throw new Error(`.release.json: no workflow ${w}`);
  }
  // One number for all of them: the highest any of them needs, and an rc number none of them has used.
  const cousins = family.some((p) => wanted.includes(p)) ? family.flatMap((prefix) => run('git', ['tag', '--list', `${prefix}*`]).split('\n')
    .map((t) => { try { return channelOf(`refs/tags/${t}`, { prefix }).core; } catch { return null; } })) : [];
  const asked = a.version.replace(/^v/, '') || [...products.flatMap((p) => [p.next, p.files]), ...cousins].filter(Boolean).sort(compareVersions).pop();
  const rc = Math.max(...products.map((p) => pick({ ...p, kind, asked }).n), 1);
  for (const p of products) Object.assign(p, pick({ ...p, kind, asked, rc }));
  const { core } = products[0], tags = products.map((p) => p.tag);
  const { bad } = check('.');
  if (bad.length) throw new Error(bad.join('\n'));
  if (kind === 'release') version(['notes', core, '--prefix', products[0].prefix]);         // refuses a release nobody described
  if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `tag=${tags.join(' ')}\nversion=${core}\nrc=${kind === 'rc' ? rc : ''}\n`);
  const said = `${tags.join(', ')}: ${kind === 'release' ? 'for everyone' : 'for testers only'}, through ${[...new Set(products.flatMap((p) => p.flows))].join(', ')}`;
  if (a.dry) return `Would cut ${said}.`;
  if (products.filter((p) => p.specs.length && writeVersion('.', p.specs, core).length).length) {
    run('git', ['-c', 'user.name=github-actions[bot]', '-c', 'user.email=41898282+github-actions[bot]@users.noreply.github.com', 'commit', '-qam', `Version ${core}`]);
    run('git', ['push', '-q', 'origin', `HEAD:${branch}`]);
  }
  for (const t of tags) run('git', ['tag', t]);
  run('git', ['push', '-q', '--atomic', 'origin', ...tags.map((t) => `refs/tags/${t}`)]);
  for (const p of products) for (const w of p.starts) run('gh', ['workflow', 'run', w.workflow, '--ref', `refs/tags/${p.tag}`, ...Object.entries(w.inputs ?? {}).flatMap(([k, v]) => ['-f', `${k}=${v}`])]);
  return `Cut ${said}.`;
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  try { const out = main(process.argv.slice(2)); console.log(out); if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, out + '\n'); }
  catch (e) { for (const l of e.message.split('\n')) console.error(`${process.env.GITHUB_ACTIONS ? '::error title=Cut a release::' : ''}${l}`); process.exit(1); }
}
