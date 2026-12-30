// Apple's product page test (product page optimization) for a new ORDER of pictures that are already public.
//
// The same pictures go into one alternative, with a chosen one first, and half the visitors see it. Nothing
// new is shown to anybody, and the page itself doesn't change unless you apply the result later. Apple still
// reviews the alternative, on its own, without an app version.
//
// A test in draft can be deleted; once started it can only be stopped, and Apple allows one at a time.
import { createHash } from 'node:crypto';
import { imageAssetUrl, versionScreenshotSets } from './preview.mjs';

const LIVE = new Set(['READY_FOR_SALE', 'READY_FOR_DISTRIBUTION']);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function liveVersion(api, appId, platform = 'IOS') {
  const r = await api.get(`/v1/apps/${appId}/appStoreVersions?filter[platform]=${platform}&limit=10&fields[appStoreVersions]=versionString,appStoreState`);
  return (r.data || []).find((v) => LIVE.has(v.attributes.appStoreState)) || null;
}

export const listTests = async (api, versionId) => (await api.get(`/v1/appStoreVersions/${versionId}/appStoreVersionExperimentsV2?limit=50`)).data || [];

// [a, b, c, d] with picture 3 first → [c, a, b, d]
export const putFirst = (list, n) => [list[n - 1], ...list.filter((_, i) => i !== n - 1)];

// Which sets the change applies to. A set without that many pictures keeps its order and stays out.
export async function planReorder(api, versionId, { first, displayTypes = null }) {
  if (!Number.isInteger(first) || first < 2) throw new Error('first is the number of the picture to move to the front (2 or more)');
  const plan = [], skipped = [];
  for (const l of await versionScreenshotSets(api, versionId)) {
    for (const s of l.sets) {
      if (displayTypes && !displayTypes.includes(s.displayType)) continue;
      if (s.screenshots.length < first) { skipped.push(`${l.locale} ${s.displayType}: ${s.screenshots.length} pictures`); continue; }
      plan.push({ locale: l.locale, displayType: s.displayType, screenshots: putFirst(s.screenshots, first) });
    }
  }
  return { plan, skipped };
}

async function upload(api, setId, shot, net) {
  const r = await net(imageAssetUrl(shot.attributes.imageAsset));
  if (!r.ok) throw new Error(`reading ${shot.attributes.fileName} → ${r.status}`);
  const buf = Buffer.from(await r.arrayBuffer());
  const made = (await api.post('/v1/appScreenshots', { data: { type: 'appScreenshots', attributes: { fileName: shot.attributes.fileName, fileSize: buf.length }, relationships: { appScreenshotSet: { data: { type: 'appScreenshotSets', id: setId } } } } })).data;
  for (const op of made.attributes.uploadOperations || []) {
    const put = await net(op.url, { method: op.method, headers: Object.fromEntries((op.requestHeaders || []).map((h) => [h.name, h.value])), body: buf.subarray(op.offset, op.offset + op.length) });
    if (!put.ok) throw new Error(`uploading ${shot.attributes.fileName} → ${put.status}`);
  }
  await api.patch(`/v1/appScreenshots/${made.id}`, { data: { type: 'appScreenshots', id: made.id, attributes: { uploaded: true, sourceFileChecksum: createHash('md5').update(buf).digest('hex') } } });
  return made.id;
}

// Make the draft. If any part fails the draft is deleted, so a half-filled test never waits in App Store Connect.
export async function createReorderTest(api, { appId, platform = 'IOS', name, plan, traffic = 50 }, { net = fetch, log = () => {} } = {}) {
  if (!plan.length) throw new Error('no set has enough pictures');
  const exp = (await api.post('/v2/appStoreVersionExperiments', { data: { type: 'appStoreVersionExperiments', attributes: { name, platform, trafficProportion: traffic }, relationships: { app: { data: { type: 'apps', id: appId } } } } })).data;
  try {
    const treatment = (await api.post('/v1/appStoreVersionExperimentTreatments', { data: { type: 'appStoreVersionExperimentTreatments', attributes: { name: 'New order' }, relationships: { appStoreVersionExperimentV2: { data: { type: 'appStoreVersionExperiments', id: exp.id } } } } })).data;
    for (const locale of [...new Set(plan.map((p) => p.locale))]) {
      const loc = (await api.post('/v1/appStoreVersionExperimentTreatmentLocalizations', { data: { type: 'appStoreVersionExperimentTreatmentLocalizations', attributes: { locale }, relationships: { appStoreVersionExperimentTreatment: { data: { type: 'appStoreVersionExperimentTreatments', id: treatment.id } } } } })).data;
      for (const p of plan.filter((x) => x.locale === locale)) {
        const set = (await api.post('/v1/appScreenshotSets', { data: { type: 'appScreenshotSets', attributes: { screenshotDisplayType: p.displayType }, relationships: { appStoreVersionExperimentTreatmentLocalization: { data: { type: 'appStoreVersionExperimentTreatmentLocalizations', id: loc.id } } } } })).data;
        for (const shot of p.screenshots) await upload(api, set.id, shot, net); // one at a time: upload order is display order
        log(`${locale} ${p.displayType}: ${p.screenshots.length} pictures`);
      }
    }
  } catch (e) {
    await api.del(`/v2/appStoreVersionExperiments/${exp.id}`).catch((x) => { e.message += ` (and the draft ${exp.id} could not be deleted: ${x.message})`; });
    throw e;
  }
  return exp.id;
}

// To App Review by itself. Refuses while anything else of this app is open there, so it can't disturb a release.
export async function submitTest(api, { appId, platform = 'IOS', testId }) {
  const open = (await api.get(`/v1/reviewSubmissions?filter[app]=${appId}&filter[platform]=${platform}&filter[state]=READY_FOR_REVIEW,WAITING_FOR_REVIEW,IN_REVIEW,UNRESOLVED_ISSUES&limit=10`)).data || [];
  if (open.length) throw new Error(`this app already has a submission with App Review (${open.map((s) => s.attributes?.state).join(', ')}): wait for it`);
  const sub = (await api.post('/v1/reviewSubmissions', { data: { type: 'reviewSubmissions', attributes: { platform }, relationships: { app: { data: { type: 'apps', id: appId } } } } })).data;
  await api.post('/v1/reviewSubmissionItems', { data: { type: 'reviewSubmissionItems', relationships: { reviewSubmission: { data: { type: 'reviewSubmissions', id: sub.id } }, appStoreVersionExperimentV2: { data: { type: 'appStoreVersionExperiments', id: testId } } } } });
  await api.patch(`/v1/reviewSubmissions/${sub.id}`, { data: { type: 'reviewSubmissions', id: sub.id, attributes: { submitted: true } } });
  return sub.id;
}

// started: true begins an approved test, false ends a running one. Read back, because Apple decides.
export async function setStarted(api, testId, started, { tries = 5, waitMs = 2000 } = {}) {
  await api.patch(`/v2/appStoreVersionExperiments/${testId}`, { data: { type: 'appStoreVersionExperiments', id: testId, attributes: { started } } });
  let a;
  for (let i = 0; i < tries; i++) {
    a = (await api.get(`/v2/appStoreVersionExperiments/${testId}`)).data.attributes;
    if (started ? a.startDate : a.endDate) break;
    await sleep(waitMs);
  }
  return a;
}
