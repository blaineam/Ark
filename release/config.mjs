// .release.json: what one repository says about its own releases. Every part of the release tooling reads it here.
//
// {
//   "tagPrefix": "v",
//   "versions": [{ "file": "project.yml", "match": "MARKETING_VERSION: \"([\\d.]+)\"" }],
//   "changelog": "CHANGELOG.md",
//   "stages": { "lint": [...], "build": [...], "unit": [...], "qa": [...], "e2e": [...], "cross-device": [...] },
//   (or "stages": "pipeline", for an app on the shared pipeline: its .github/pipeline.json says the rest)
//   "products": { "android-v": { "versions": [...] } }      other tag prefixes, each with what differs
// }
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export const STAGES = ['lint', 'build', 'unit', 'qa', 'e2e', 'cross-device'];

export function forPrefix(cfg, prefix) {
  const { products = {}, ...base } = cfg || {};
  return { ...base, tagPrefix: prefix || base.tagPrefix || 'v', ...(products[prefix] || {}) };
}

/** "stages": "pipeline" means the app's own .github/pipeline.json says what each stage runs (ci/pipeline). */
export function stagesOf(cfg, pipeline) {
  if (cfg.stages !== 'pipeline') return cfg.stages;
  if (!pipeline) throw new Error('This app has no test pipeline yet (.github/pipeline.json), so nothing can be released with a tag.');
  return Object.fromEntries(STAGES.map((stage) => {
    const said = pipeline[stage === 'build' ? 'builds' : stage];
    if (typeof said === 'string') return [stage, said];
    return [stage, said && Object.keys(said).length ? [{ workflow: 'pipeline.yml', jobs: `* / ${stage} / *` }] : null];
  }));
}

export function readConfig(dir, prefix) {
  const f = join(dir, '.release.json');
  return forPrefix(existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')) : {}, prefix);
}
