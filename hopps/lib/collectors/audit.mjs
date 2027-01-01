// The private audit file, read again every 15 minutes, so the Security page follows the work: the state of each finding
// and the version that carries its fix. For a fix that goes out as a GitHub release it also looks that release up.
// Read only. The slower GitHub alerts stay in collectors/security.mjs.
import { putSnapshot, get, now } from '../db.mjs';
import { parseAudit } from '../posture.mjs';
import { readAudit, ghApi, needs as ghNeeds } from './security.mjs';
import { loadConfig } from '../config.mjs';

export const meta = { name: 'audit', label: 'Security: audit file + where fixes stand', everyMinutes: 15 };
export const needs = async () => { const a = (await loadConfig()).security?.audit; return !a ? 'an audit file (hopps security audit)' : a.file ? null : ghNeeds(); };
const stored = (key) => { try { return JSON.parse(get("SELECT json FROM snapshots WHERE source = 'security' AND app = '_board' AND key = ?", key)?.json || 'null'); } catch { return null; } };

export async function collect({ cfg, api = ghApi }) {
  const file = await readAudit(cfg.security?.audit, api);
  if (!file) return 'no audit file set';
  const audit = parseAudit(file);
  if (stored('audit')?.file !== file || Date.now() - Date.parse(stored('audit')?.readAt || 0) > 3600_000) putSnapshot('security', '_board', 'audit', { file, readAt: now() });
  // A release that is out stays out, so each one is asked for only until it is found.
  const seen = stored('releases') || {}, out = structuredClone(seen);
  const wanted = new Set(audit.findings.flatMap((f) => f.ships).filter((x) => x.platform === 'GITHUB').flatMap((x) => (audit.apps.find((a) => a.id === x.app)?.repos || []).slice(0, 1).map((r) => `${r} ${x.version}`)));
  for (const w of [...wanted].slice(0, 20)) {
    const [repo, version] = w.split(' ');
    if (out[repo]?.includes(version)) continue;
    const r = await api(`repos/${repo}/releases/tags/v${version}`);
    if (r.status === 200 && r.body && !r.body.draft && !r.body.prerelease) (out[repo] ||= []).push(version);
  }
  if (JSON.stringify(out) !== JSON.stringify(seen)) putSnapshot('security', '_board', 'releases', out);
  const with_ = audit.findings.filter((f) => f.ships.length).length;
  return `${audit.findings.length} findings · ${with_} in a named version`;
}
