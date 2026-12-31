// Made-up data for looking at the Security page.
import { mkdirSync, writeFileSync } from 'node:fs';
const home = process.env.HOPPS_HOME; mkdirSync(home, { recursive: true });
const day = (n) => new Date(Date.now() - n * 864e5).toISOString();
const names = ['Kite', 'Lantern', 'Pocket Drum', 'Marble Run', 'Field Notes', 'Tide Table', 'Origami', 'Night Train', 'Sundial'];
writeFileSync(`${home}/config.json`, JSON.stringify({ port: Number(process.env.HOPPS_PORT || 8787), apps: Object.fromEntries(names.map((n) => [n, { dir: `/nowhere/${n}` }])) }));
const { putSnapshot, open } = await import(`${process.env.HOPPS_DIR}/lib/db.mjs`); open();
const id = (n) => n.toLowerCase().replace(/ /g, '-');
const F = [['Kite', 'high', 'handed over', 'Opening a file from a stranger could show them your saved places.', 'Goes in after the current release.'], ['Lantern', 'medium', 'fix written', 'Old backups are kept after you delete your account.', ''], ['Pocket Drum', 'medium', 'being fixed', "The privacy page doesn't mention the service used for shared songs, which is a rather long sentence to see how the card wraps.", ''], ['Marble Run', 'low', 'handed over', 'The level editor writes its log to a shared folder.', ''], ['Field Notes', 'medium', 'fixed', 'Notes were readable on a locked phone.', '']];
const ok = (n, note = '') => ({ r: 'ok', at: day(n), note });
const audit = { owner: 'example', audit: { last: day(3), next: day(-88) }, apps: [...names.slice(0, 7), 'Sync service'].map((n) => ({ id: id(n), name: n, group: n === 'Sync service' ? 'behind' : 'app', repos: [id(n)], checks: { secrets: ok(3, 'No keys in the code or its history'), build: ok(3, 'No way in for strangers'), audit: ok(n === 'Origami' ? 140 : 3), privacy: n === 'Pocket Drum' ? { r: 'found', at: day(3) } : ok(3) } })),
  findings: F.map(([a, severity, state, title, note], i) => ({ id: `x-${i}`, apps: [id(a)], severity, state, title, note, ...(state === 'fixed' ? { fixedAt: day(1), proof: 'Released in 2.1.' } : {}) })) };
putSnapshot('security', '_board', 'audit', { file: JSON.stringify(audit), readAt: day(0) });
const repo = (o = {}) => ({ libs: { r: 'ok', n: 0, at: day(0.05) }, code: { r: 'ok', n: 0, at: day(4), tool: 'CodeQL' }, secrets: { r: 'ok', n: 0, at: day(0.05) }, alerts: [], ...o });
const repos = Object.fromEntries([...names, 'Sync service'].map((n) => [`example/${id(n)}`, repo()]));
repos['example/tide-table'] = repo({ libs: { r: 'found', n: 1, at: day(0.05) }, alerts: [{ kind: 'library', number: 1, name: 'left-kite', severity: 'high', fixed: null, build: false, at: day(1) }] });
putSnapshot('security', '_board', 'github', { at: day(0.05), repos, remotes: names.map((n) => ({ app: n, repo: `example/${id(n)}` })), problem: null });
