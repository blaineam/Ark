// .release.json: what one repository says about its own releases. Every part of the release tooling reads it here.
//
// {
//   "tagPrefix": "v",
//   "versions": [{ "file": "project.yml", "match": "MARKETING_VERSION: \"([\\d.]+)\"" }],
//   "changelog": "CHANGELOG.md",
//   "stages": { "lint": [...], "build": [...], "unit": [...], "qa": [...], "e2e": [...], "cross-device": [...] },
//   "products": { "android-v": { "versions": [...] } }      other tag prefixes, each with what differs
// }
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export const STAGES = ['lint', 'build', 'unit', 'qa', 'e2e', 'cross-device'];

export function forPrefix(cfg, prefix) {
  const { products = {}, ...base } = cfg || {};
  return { ...base, tagPrefix: prefix || base.tagPrefix || 'v', ...(products[prefix] || {}) };
}

export function readConfig(dir, prefix) {
  const f = join(dir, '.release.json');
  return forPrefix(existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')) : {}, prefix);
}
