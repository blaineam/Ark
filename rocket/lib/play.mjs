// Rocket — Google Play Android Publisher API v3 helpers.
//
// Mirrors the shape of asc.mjs: a tiny auth helper (`makePlayToken`), a thin
// request client (`play(...)`), then the handful of higher-level endpoints
// Rocket actually drives. Zero dependencies — Node's built-in fetch + crypto.
//
// AUTH — same service account the Haven `android.yml` workflow uses. A Google
// Cloud service-account JSON (client_email + private_key + token_uri) is signed
// into a short-lived RS256 JWT, exchanged at the token endpoint for an OAuth2
// bearer good for the androidpublisher scope. No user interaction, no refresh
// token — the JWT-bearer grant is the server-to-server flow.
//
// THE EDIT MODEL — every mutation on Play happens inside an "edit": you
// `edits.insert` to open one (returns an id), stack changes (upload a bundle,
// assign it to a track, patch a listing), then `edits.commit` to apply them
// atomically. An uncommitted edit expires on its own; `edits.delete` throws one
// away (used by the read-only status path so a status check leaves no trace).
import { readFile } from 'node:fs/promises';
import { createSign } from 'node:crypto';

const BASE = 'https://androidpublisher.googleapis.com/androidpublisher/v3';
// Media uploads (AAB/APK bytes) go to the /upload/ variant of the same host.
const UPLOAD_BASE = 'https://androidpublisher.googleapis.com/upload/androidpublisher/v3';
const TOKEN_SCOPE = 'https://www.googleapis.com/auth/androidpublisher';

const b64 = (b) => Buffer.from(b).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

// Resolve a service-account JSON from either an inline JSON string or a file
// path into a parsed SA object. Accepts what the env/config resolvers hand us
// (see config.mjs resolvePlayCreds).
export async function loadServiceAccount(raw) {
  if (!raw) throw new Error('no Google Play service account provided (set PLAY_SERVICE_ACCOUNT_JSON)');
  const trimmed = raw.trimStart();
  const text = trimmed.startsWith('{') ? raw : await readFile(raw, 'utf8').catch((e) => {
    // Never echo the value: a quoted or base64 key lands here as a "path".
    throw new Error(`Play service account could not be read (${e.code || 'error'}): PLAY_SERVICE_ACCOUNT_JSON must be a readable file path or inline JSON`);
  });
  let sa;
  try { sa = JSON.parse(text); } catch { throw new Error('Play service account is not valid JSON'); }
  if (!sa.client_email || !sa.private_key) throw new Error('Play service account JSON missing client_email/private_key');
  return sa;
}

// Service-account JSON → OAuth2 access token (JWT-bearer grant).
export async function makePlayToken(serviceAccount) {
  const sa = typeof serviceAccount === 'string' ? await loadServiceAccount(serviceAccount) : serviceAccount;
  const tokenUri = sa.token_uri || 'https://oauth2.googleapis.com/token';
  const now = Math.floor(Date.now() / 1000);
  const header = { alg: 'RS256', typ: 'JWT' };
  const claims = { iss: sa.client_email, scope: TOKEN_SCOPE, aud: tokenUri, iat: now, exp: now + 3600 };
  const signingInput = `${b64(JSON.stringify(header))}.${b64(JSON.stringify(claims))}`;
  const signer = createSign('RSA-SHA256');
  signer.update(signingInput);
  const assertion = `${signingInput}.${b64(signer.sign(sa.private_key))}`;

  const r = await fetch(tokenUri, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion }),
  });
  const json = await r.json().catch(() => ({}));
  if (!r.ok || !json.access_token) {
    const detail = json.error_description || json.error || r.statusText;
    throw new Error(`Google Play token exchange failed → ${r.status} ${detail}`);
  }
  return json.access_token;
}

// Thin request client bound to one package. get/post/put/patch/del mirror asc().
export function play(token, packageName) {
  if (!packageName) throw new Error('Google Play client needs a packageName (config: app.play.packageName)');
  const call = async (method, path, body) => {
    const r = await fetch(BASE + path, {
      method,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (r.status === 204) return {};
    const json = await r.json().catch(() => ({}));
    if (!r.ok) {
      const detail = json?.error?.message || json?.error?.errors?.map((e) => e.message).join('; ') || r.statusText;
      throw new Error(`Play ${method} ${path} → ${r.status} ${detail}`);
    }
    return json;
  };
  return {
    pkg: packageName,
    token,
    get: (p) => call('GET', p),
    post: (p, b) => call('POST', p, b),
    put: (p, b) => call('PUT', p, b),
    patch: (p, b) => call('PATCH', p, b),
    del: (p) => call('DELETE', p),
    // Upload raw bytes (AAB) to the /upload/ endpoint for the current edit.
    uploadBundle: async (editId, bytes) => {
      const url = `${UPLOAD_BASE}/applications/${encodeURIComponent(packageName)}/edits/${editId}/bundles?uploadType=media`;
      const r = await fetch(url, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/octet-stream' },
        body: bytes,
      });
      const json = await r.json().catch(() => ({}));
      if (!r.ok) {
        const detail = json?.error?.message || r.statusText;
        throw new Error(`Play bundle upload → ${r.status} ${detail}`);
      }
      return json; // { versionCode, sha1, sha256 }
    },
  };
}

// ---- edits ----------------------------------------------------------------

const enc = encodeURIComponent;

export async function editsInsert(api) {
  const r = await api.post(`/applications/${enc(api.pkg)}/edits`, {});
  return r; // { id, expiryTimeSeconds }
}
export async function editsCommit(api, editId, { changesNotSentForReview = false } = {}) {
  const q = changesNotSentForReview ? '?changesNotSentForReview=true' : '';
  return api.post(`/applications/${enc(api.pkg)}/edits/${editId}:commit${q}`, {});
}
export async function editsDelete(api, editId) {
  return api.del(`/applications/${enc(api.pkg)}/edits/${editId}`).catch(() => ({}));
}

// Run `fn(editId)` inside a throwaway edit, deleting it afterwards. For
// read-only introspection (status) so a status check never leaves an open edit.
export async function withReadEdit(api, fn) {
  const edit = await editsInsert(api);
  try { return await fn(edit.id); }
  finally { await editsDelete(api, edit.id); }
}

// ---- bundles --------------------------------------------------------------

// Upload an AAB (path) into an edit → the assigned versionCode.
export async function uploadBundle(api, editId, aabPath) {
  const bytes = await readFile(aabPath);
  return api.uploadBundle(editId, bytes); // { versionCode, ... }
}

// List bundles already present in the app (their versionCodes).
export async function listBundles(api, editId) {
  const r = await api.get(`/applications/${enc(api.pkg)}/edits/${editId}/bundles`);
  return r.bundles || [];
}

// ---- tracks ---------------------------------------------------------------

export const PLAY_TRACKS = ['internal', 'alpha', 'beta', 'production'];

// Assign versionCode(s) to a track with release notes + optional staged rollout.
//   status: 'completed' (fully live) | 'inProgress' (staged) | 'draft' | 'halted'
//   userFraction: 0..1 — only meaningful for status 'inProgress'
export async function tracksUpdate(api, editId, track, { versionCodes, releaseNotes, userFraction, status = 'completed', releaseName } = {}) {
  const release = { status };
  if (versionCodes?.length) release.versionCodes = versionCodes.map(String);
  if (releaseName) release.name = releaseName;
  if (status === 'inProgress' && userFraction != null && userFraction !== '' && Number(userFraction) < 1) {
    release.userFraction = Number(userFraction);
  }
  if (releaseNotes?.length) release.releaseNotes = releaseNotes; // [{ language, text }]
  return api.put(`/applications/${enc(api.pkg)}/edits/${editId}/tracks/${track}`, {
    track,
    releases: [release],
  });
}

export async function tracksGet(api, editId, track) {
  return api.get(`/applications/${enc(api.pkg)}/edits/${editId}/tracks/${track}`).catch(() => null);
}

export async function tracksList(api, editId) {
  const r = await api.get(`/applications/${enc(api.pkg)}/edits/${editId}/tracks`);
  return r.tracks || [];
}

// ---- listings (title / short / full description) --------------------------

export async function listingsUpdate(api, editId, language, { title, shortDescription, fullDescription } = {}) {
  const body = { language };
  if (title != null) body.title = title;
  if (shortDescription != null) body.shortDescription = shortDescription;
  if (fullDescription != null) body.fullDescription = fullDescription;
  return api.put(`/applications/${enc(api.pkg)}/edits/${editId}/listings/${language}`, body);
}

export async function listingsGet(api, editId, language) {
  return api.get(`/applications/${enc(api.pkg)}/edits/${editId}/listings/${language}`).catch(() => null);
}

// ---- status read ----------------------------------------------------------

// A snapshot of every track + its current releases (versionCodes/status/
// userFraction). Opens a read-only edit, reads, discards it.
export async function playStatus(api) {
  return withReadEdit(api, async (editId) => {
    const tracks = await tracksList(api, editId);
    return tracks.map((t) => ({
      track: t.track,
      releases: (t.releases || []).map((r) => ({
        name: r.name,
        status: r.status,
        versionCodes: r.versionCodes || [],
        userFraction: r.userFraction,
      })),
    }));
  });
}
