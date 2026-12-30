// Loaded into Rocket by test-release-tag.mjs (node --import): App Store Connect, Google Play and the Microsoft Store,
// pretending. Every write is noted in $FAKE_LOG, and nothing leaves the machine.
import { appendFileSync } from 'node:fs';
const note = (line) => appendFileSync(process.env.FAKE_LOG, line + '\n');
const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json' } });
let attached = false;
const VERSION = process.env.FAKE_VERSION;
const version = { type: 'appStoreVersions', id: 'V1', attributes: { versionString: VERSION, appStoreState: 'PREPARE_FOR_SUBMISSION', platform: 'IOS' } };
const build = { type: 'builds', id: 'B7', attributes: { version: '7', processingState: 'VALID', uploadedDate: '2026-01-01T00:00:00Z' } };

globalThis.fetch = async (url, init = {}) => {
  const u = new URL(url), p = u.pathname, method = init.method || 'GET';
  if (/oauth2|\/token$/.test(p)) return json({ access_token: 'pretend', expires_in: 3600 });
  if (method !== 'GET') note(`${method} ${u.host}${p} ${typeof init.body === 'string' ? init.body : ''}`.trim());
  if (u.host === 'api.appstoreconnect.apple.com') {
    if (p === '/v1/apps') return json({ data: [{ type: 'apps', id: 'A1', attributes: { name: 'Pretend' } }] });
    if (/\/appStoreVersions$/.test(p) && method === 'GET') return json({ data: u.searchParams.get('filter[platform]') === 'IOS' ? [version] : [] });
    if (p === '/v1/appStoreVersions/V1' && method === 'PATCH') { attached = true; return json({ data: version }); }
    if (p === '/v1/appStoreVersions/V1/build') return json({ data: attached ? build : null });
    if (p === '/v1/builds') return json({ data: [build] });
    if (p === '/v1/builds/B7') return json({ data: build });
    if (p === '/v1/reviewSubmissions' && method === 'POST') return json({ data: { type: 'reviewSubmissions', id: 'S1', attributes: { state: 'READY_FOR_REVIEW' } } }, 201);
    if (p === '/v1/reviewSubmissionItems') return json({ data: { type: 'reviewSubmissionItems', id: 'I1' } }, 201);
    if (method === 'GET') return json({ data: [] });
    return json({ data: { id: 'X' } });
  }
  if (u.host === 'androidpublisher.googleapis.com') {
    if (/\/bundles$/.test(p)) return json({ versionCode: 7, bundles: [{ versionCode: 7 }] });
    return json({ id: 'E1' });
  }
  if (u.host === 'manage.devcenter.microsoft.com') return json({ id: 'M1', status: 'Published', fileUploadUrl: 'https://upload.invalid/x' });
  return json({});
};
