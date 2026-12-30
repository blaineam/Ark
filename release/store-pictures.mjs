#!/usr/bin/env node
// Finished store pictures (store-pictures/ in an app's repository): their fingerprint, and whether they may go up.
//   store-pictures.mjs hash [folder]        the fingerprint to put in pictures.json's "approved" once they were looked at
//   store-pictures.mjs check [folder]       fails unless every picture is where it belongs and is a PNG
//   store-pictures.mjs approved [folder]    says true only when the folder is exactly what was approved
// The release never draws or changes a picture. Without an approved folder the stores keep the pictures they have.
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const files = (dir) => readdirSync(dir, { withFileTypes: true, recursive: true })
  .filter((e) => e.isFile() && !e.name.startsWith('.')).map((e) => relative(dir, join(e.parentPath, e.name)).split(sep).join('/'))
  .filter((f) => f !== 'pictures.json').sort();

export function hash(dir) {
  const h = createHash('sha256');
  for (const f of files(dir)) h.update(`${f}\0${createHash('sha256').update(readFileSync(join(dir, f))).digest('hex')}\n`);
  return h.digest('hex');
}

const LOCALE = '[a-z]{2,3}(-[A-Za-z]{2,4})?';
const PLACES = [
  `apple/${LOCALE}/(iphone-6\\.9|ipad-13|mac|tv|watch-46mm|watch-ultra-49mm|vision)/\\d\\d`, `apple/(header|search)/${LOCALE}`,
  `play/${LOCALE}/(phone|tablet7|tablet10)/\\d\\d`, `play/${LOCALE}/feature-graphic`, `windows/${LOCALE}/\\d\\d`, 'site/\\d\\d',
].map((p) => new RegExp(`^${p}\\.png$`));

export function check(dir) {
  const bad = [];
  for (const f of files(dir)) {
    if (!PLACES.some((p) => p.test(f))) { bad.push(`${f}: no store reads a picture from here`); continue; }
    if (readFileSync(join(dir, f)).subarray(0, 8).toString('hex') !== '89504e470d0a1a0a') bad.push(`${f}: not a PNG`);
  }
  return bad;
}

export function approved(dir) {
  const f = join(dir, 'pictures.json');
  if (!existsSync(f)) return false;
  const { approved: a } = JSON.parse(readFileSync(f, 'utf8'));
  return !!a && a === hash(dir);
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [what, dir = 'store-pictures'] = process.argv.slice(2);
  if (!existsSync(dir)) { console.log(what === 'approved' ? 'false' : `no ${dir} folder`); process.exit(what === 'hash' ? 1 : 0); }
  if (what === 'hash') console.log(hash(dir));
  else if (what === 'approved') console.log(approved(dir) && !check(dir).length);
  else if (what === 'check') { const bad = check(dir); bad.forEach((b) => console.error(b)); process.exit(bad.length ? 1 : 0); }
  else { console.error('say hash, check or approved'); process.exit(64); }
}
