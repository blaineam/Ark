// Rocket — App Store Connect API helpers (JWT ES256 + the endpoints Rocket needs).
import { readFile } from 'node:fs/promises';
import { createPrivateKey, sign } from 'node:crypto';

const API = 'https://api.appstoreconnect.apple.com';
const b64 = (b) => Buffer.from(b).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

export async function makeToken({ keyPath, keyId, issuerId }) {
  const pem = await readFile(keyPath, 'utf8');
  const header = { alg: 'ES256', kid: keyId, typ: 'JWT' };
  const now = Math.floor(Date.now() / 1000);
  const payload = { iss: issuerId, iat: now, exp: now + 1140, aud: 'appstoreconnect-v1' };
  const signingInput = `${b64(JSON.stringify(header))}.${b64(JSON.stringify(payload))}`;
  const sig = sign('sha256', Buffer.from(signingInput), { key: createPrivateKey(pem), dsaEncoding: 'ieee-p1363' });
  return `${signingInput}.${b64(sig)}`;
}

export function asc(token) {
  const call = async (method, path, body) => {
    const r = await fetch(API + path, {
      method,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (r.status === 204) return {};
    const json = await r.json().catch(() => ({}));
    if (!r.ok) {
      const detail = json?.errors?.map((e) => `${e.title}: ${e.detail}`).join('; ') || r.statusText;
      // A 409's real cause is often only in meta.associatedErrors — the
      // top-level "not in valid state" hides e.g. ITEM_PART_OF_ANOTHER_SUBMISSION.
      // Surface it in the message and as codes.
      const associated = (json?.errors || []).flatMap((e) =>
        Object.values(e.meta?.associatedErrors || {}).flat());
      const more = associated.map((e) => `${e.code}: ${e.detail}`).join('; ');
      const err = new Error(`ASC ${method} ${path} → ${r.status} ${detail}${more ? ` [${more}]` : ''}`);
      err.status = r.status;
      err.codes = [...(json?.errors || []), ...associated].map((e) => e.code).filter(Boolean);
      err.associated = associated;
      throw err;
    }
    return json;
  };
  return {
    get: (p) => call('GET', p),
    post: (p, b) => call('POST', p, b),
    patch: (p, b) => call('PATCH', p, b),
    del: (p) => call('DELETE', p),
  };
}

// States in which ASC actually permits edits. WAITING_FOR_REVIEW is
// deliberately NOT here: ASC half-accepts some writes in that state, which
// silently mutates the version sitting in the review queue. Pull the
// submission (developer-reject) first if an in-review version must change.
export const EDITABLE = new Set([
  'PREPARE_FOR_SUBMISSION', 'DEVELOPER_REJECTED', 'REJECTED',
  'METADATA_REJECTED', 'INVALID_BINARY',
]);

export async function resolveApp(api, bundleId) {
  const r = await api.get(`/v1/apps?filter[bundleId]=${encodeURIComponent(bundleId)}&fields[apps]=name,bundleId`);
  return r.data?.[0] || null;
}

// Find the editable appStoreVersion for a platform (optionally create a draft).
export async function editableVersion(api, appId, platform, { create } = {}) {
  const r = await api.get(`/v1/apps/${appId}/appStoreVersions?filter[platform]=${platform}&limit=10&fields[appStoreVersions]=versionString,appStoreState,platform`);
  const versions = r.data || [];
  let v = versions.find((x) => EDITABLE.has(x.attributes.appStoreState));
  if (!v && create) {
    const created = await api.post('/v1/appStoreVersions', {
      data: {
        type: 'appStoreVersions',
        attributes: { platform, versionString: create },
        relationships: { app: { data: { type: 'apps', id: appId } } },
      },
    });
    v = created.data;
  }
  return v || null;
}

// Find a specific appStoreVersion by its versionString on a platform.
export async function versionByString(api, appId, platform, versionString) {
  const r = await api.get(
    `/v1/apps/${appId}/appStoreVersions?filter[platform]=${platform}&limit=20` +
    `&fields[appStoreVersions]=versionString,appStoreState,platform`
  );
  return (r.data || []).find((v) => v.attributes.versionString === versionString) || null;
}

// Builds for a platform + marketing (preReleaseVersion) version, newest first.
// preReleaseVersion.version is the marketing string (e.g. "5.4.2"); build.version
// is the build number (e.g. "832"). Optionally narrow to one build number.
export async function buildsForVersion(api, appId, platform, marketingVersion, buildNumber) {
  let path =
    `/v1/builds?filter[app]=${appId}` +
    `&filter[preReleaseVersion.platform]=${platform}` +
    `&filter[preReleaseVersion.version]=${encodeURIComponent(marketingVersion)}` +
    `&fields[builds]=version,processingState,uploadedDate&sort=-uploadedDate&limit=50`;
  if (buildNumber) path += `&filter[version]=${encodeURIComponent(buildNumber)}`;
  const r = await api.get(path);
  return r.data || [];
}

// One build, read straight from its own resource. The /v1/builds LIST is served
// from an index that can show a just-uploaded build as VALID while the binary is
// still PROCESSING; builds/{id} is the authoritative state. Submitting on the
// list's word attaches an unprocessed binary and ASC flips the version to
// INVALID_BINARY and auto-rejects the submission. Always confirm here before attaching.
export async function buildById(api, buildId) {
  const r = await api.get(`/v1/builds/${buildId}?fields[builds]=version,processingState,uploadedDate`);
  return r?.data || null;
}

// Attach a build to an editable appStoreVersion (sets the to-one build relationship).
export async function attachBuildToVersion(api, versionId, buildId) {
  return api.patch(`/v1/appStoreVersions/${versionId}`, {
    data: {
      type: 'appStoreVersions',
      id: versionId,
      relationships: { build: { data: { type: 'builds', id: buildId } } },
    },
  });
}

// The build currently attached to a version (or null).
export async function versionBuild(api, versionId) {
  const r = await api.get(`/v1/appStoreVersions/${versionId}/build?fields[builds]=version`).catch(() => null);
  return r?.data || null;
}

// Cancel an open reviewSubmission. ASC keeps at most one open submission per
// app+platform, so a wedged one blocks every later submit until it is cleared.
export async function cancelReviewSubmission(api, subId) {
  return api.patch(`/v1/reviewSubmissions/${subId}`, {
    data: { type: 'reviewSubmissions', id: subId, attributes: { canceled: true } },
  });
}

// The appStoreVersion and backgroundAssetVersion ids already live (not
// REMOVED) as items on a submission.
export async function reviewSubmissionItemIds(api, subId) {
  const r = await api.get(
    `/v1/reviewSubmissions/${subId}/items?include=appStoreVersion,backgroundAssetVersion&limit=50`
  ).catch(() => ({}));
  const versions = new Set(), packs = new Set();
  for (const item of r.data || []) {
    if (item.attributes?.state === 'REMOVED') continue;
    const v = item.relationships?.appStoreVersion?.data?.id;
    const p = item.relationships?.backgroundAssetVersion?.data?.id;
    if (v) versions.add(v);
    if (p) packs.add(p);
  }
  return { versions, packs };
}

export async function reviewSubmissionVersionIds(api, subId) {
  return (await reviewSubmissionItemIds(api, subId)).versions;
}

// Apple-hosted Background Assets packs. They're reviewed like binaries: until
// the app's first version is approved every pack must ride in the SAME review
// submission as that version, and later an app version that needs a new pack
// version must be submitted with it. `rocket submit` used to add only the
// appStoreVersion, so an app's packs had to be attached by hand.
//
// Per non-archived pack, the NEWEST version for `platform` decides:
//   appStoreRelease PREPARE_FOR_SUBMISSION / *REJECTED → attach it
//   WAITING_FOR_REVIEW / IN_REVIEW / live states        → nothing to do
//   version state not COMPLETE (processing, failed)     → a problem: submitting
//                                                          now would ship an app
//                                                          without the pack it needs
// Only the newest counts: an older unreviewed version is superseded, and
// submitting it would ship stale content.
const PACK_SUBMITTABLE = new Set(['PREPARE_FOR_SUBMISSION', 'DEVELOPER_REJECTED', 'REJECTED']);
const PACK_SETTLED = new Set([
  'WAITING_FOR_REVIEW', 'IN_REVIEW', 'ACCEPTED', 'APPROVED', 'READY_FOR_DISTRIBUTION',
  'READY_FOR_SALE', 'DISTRIBUTED', 'REPLACED_WITH_NEW_VERSION',
]);

export async function assetPackPlan(api, appId, platform) {
  const plan = { attach: [], settled: [], problems: [] };
  const r = await api.get(`/v1/apps/${appId}/backgroundAssets?limit=200`).catch((e) => {
    // Most apps have no packs; an endpoint error must not be mistaken for "none".
    plan.problems.push(`could not list asset packs: ${e.message.split('\n')[0]}`);
    return { data: [] };
  });
  for (const pack of r.data || []) {
    if (pack.attributes?.archived) continue;
    const name = pack.attributes?.assetPackIdentifier || pack.id;
    const vs = await api.get(`/v1/backgroundAssets/${pack.id}/versions?include=appStoreRelease&limit=200`);
    const releases = new Map((vs.included || [])
      .filter((x) => x.type === 'backgroundAssetVersionAppStoreReleases')
      .map((x) => [x.id, x.attributes?.state]));
    const newest = (vs.data || [])
      .filter((v) => (v.attributes?.platforms || []).includes(platform))
      .sort((x, y) => Number(y.attributes.version) - Number(x.attributes.version))[0];
    if (!newest) continue; // pack doesn't ship on this platform
    const label = `${name} v${newest.attributes.version}`;
    if (newest.attributes.state !== 'COMPLETE') {
      plan.problems.push(`${label} is ${newest.attributes.state} — wait for processing, or fix the upload`);
      continue;
    }
    const release = releases.get(newest.relationships?.appStoreRelease?.data?.id);
    const entry = { id: newest.id, pack: name, version: newest.attributes.version, release, label };
    if (PACK_SUBMITTABLE.has(release)) plan.attach.push(entry);
    else if (PACK_SETTLED.has(release)) plan.settled.push(entry);
    else plan.problems.push(`${label} has App Store release state ${release || 'unknown'} — check it in App Store Connect`);
  }
  return plan;
}

// Submit a version for App Store review via the reviewSubmissions flow:
// create-or-reuse an open submission for the platform, add the version as an
// item, then flip submitted=true. log(msg) receives progress lines.
//
// A submission in UNRESOLVED_ISSUES (an item was rejected) is NOT reusable —
// ASC refuses both the item POST ("reviewSubmission state does not allow adding
// more items") and the submitted=true PATCH, so blindly reusing it wedges the
// version forever. Either cancel it first
// (cancelStuck) or stop with instructions.
//
// `packs` (from assetPackPlan().attach) are added as backgroundAssetVersion
// items on the same submission, before it is submitted. A pack that won't add
// stops the submit: the version would reach users without data it needs.
export async function submitVersionForReview(api, appId, platform, versionId, log = () => {}, { cancelStuck = false, packs = [], retryDelayMs = 10_000, pollDelayMs = 3_000 } = {}) {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const openSubs = async () => {
    const r = await api.get(
      `/v1/reviewSubmissions?filter[app]=${appId}&filter[platform]=${platform}` +
      `&filter[state]=READY_FOR_REVIEW,UNRESOLVED_ISSUES&fields[reviewSubmissions]=state,platform&limit=10`
    ).catch(() => ({ data: [] }));
    return r.data || [];
  };

  let sub = (await openSubs())[0] || null;
  let canceledId = null;

  if (sub && sub.attributes?.state === 'UNRESOLVED_ISSUES') {
    if (!cancelStuck) {
      const e = new Error(
        `reviewSubmission ${sub.id} is UNRESOLVED_ISSUES — ASC will not accept new items on it, so this submit cannot proceed.\n` +
        `  Re-run with --cancel-stuck to cancel it and open a fresh submission,\n` +
        `  or cancel the submission in App Store Connect (App Review → Remove/Cancel Submission) and re-run.`
      );
      e.stuckSubmissionId = sub.id;
      throw e;
    }
    log(`reviewSubmission ${sub.id} is UNRESOLVED_ISSUES — canceling it (--cancel-stuck)`);
    await cancelReviewSubmission(api, sub.id);
    canceledId = sub.id;
    // ASC needs a beat to move it out of the open set; re-read rather than
    // assume, so we never create a second submission alongside a live one.
    for (let i = 0; i < 10; i++) {
      await sleep(pollDelayMs);
      const still = (await openSubs()).find((s) => s.id === sub.id);
      if (!still) break;
      if (i === 9) throw new Error(`reviewSubmission ${sub.id} still open after cancel — cancel it in App Store Connect and re-run`);
    }
    // Leaving the open set is not the same as letting go of its items: the
    // canceled submission keeps the version (CANCELING) until it reads
    // COMPLETE, and until then adding the version elsewhere 409s
    // ITEM_PART_OF_ANOTHER_SUBMISSION — sometimes for well over 30 s.
    // Wait for COMPLETE; the item-add retry below is the
    // backstop if it takes longer than this.
    for (let i = 0; i < 40; i++) {
      const r = await api.get(`/v1/reviewSubmissions/${canceledId}?fields[reviewSubmissions]=state`).catch(() => null);
      const state = r?.data?.attributes?.state;
      if (!state || state === 'COMPLETE') break;
      if (i === 0) log(`reviewSubmission ${canceledId} is ${state} — waiting for it to release its items`);
      await sleep(pollDelayMs);
    }
    sub = (await openSubs()).find((s) => s.attributes?.state !== 'UNRESOLVED_ISSUES') || null;
  }

  if (!sub) {
    const created = await api.post('/v1/reviewSubmissions', {
      data: {
        type: 'reviewSubmissions',
        attributes: { platform },
        relationships: { app: { data: { type: 'apps', id: appId } } },
      },
    });
    sub = created.data;
  }
  log(`reviewSubmission ${sub.id} (${sub.attributes?.state || 'new'})`);

  // Adding the item is load-bearing: if it fails and we PATCH submitted=true
  // anyway, we either submit somebody else's item or 409 with a confusing
  // "appStoreVersions ... is not in valid state". Only "already an item" is OK.
  const addItem = (rel, type, id) => api.post('/v1/reviewSubmissionItems', {
    data: {
      type: 'reviewSubmissionItems',
      relationships: {
        reviewSubmission: { data: { type: 'reviewSubmissions', id: sub.id } },
        [rel]: { data: { type, id } },
      },
    },
  });
  const existing = await reviewSubmissionItemIds(api, sub.id);

  if (existing.versions.has(versionId)) {
    log('item already on submission');
  } else {
    // Straight after a canceled submission (--cancel-stuck, or a pulled
    // review) the version briefly still reads as taken and the POST 409s
    // "not in valid state"; ~10s later the same POST succeeds. Retry only
    // that error.
    //
    // When the associated error says the version still belongs to the
    // submission THIS run canceled, it is the same settling taking longer, so
    // the budget is ~3 min, not 30 s. Belonging to any other submission is a
    // real conflict (a live review): fail at once, naming it.
    for (let attempt = 1; ; attempt++) {
      try {
        await addItem('appStoreVersion', 'appStoreVersions', versionId);
        log('item added');
        break;
      } catch (e) {
        const holder = (e.associated || []).find((a) => a.code === 'ITEM_PART_OF_ANOTHER_SUBMISSION');
        const heldByCanceled = !!(holder && canceledId && holder.detail?.includes(canceledId));
        const budget = heldByCanceled ? 18 : holder ? 1 : 4;
        if (attempt < budget && /not in valid state/i.test(e.message)) {
          const why = heldByCanceled ? `still held by canceled reviewSubmission ${canceledId}` : 'state still settling';
          log(`version not accepted yet (${why}) — retry ${attempt}/${budget - 1} in ${Math.round(retryDelayMs / 1000)}s`);
          await sleep(retryDelayMs);
          continue;
        }
        const err = new Error(`could not add this version to reviewSubmission ${sub.id}: ${e.message.split('\n')[0]}`);
        err.stuckSubmissionId = sub.id;
        throw err;
      }
    }
  }

  for (const p of packs) {
    if (existing.packs.has(p.id)) { log(`asset pack ${p.label} already on submission`); continue; }
    try {
      await addItem('backgroundAssetVersion', 'backgroundAssetVersions', p.id);
      log(`asset pack ${p.label} added`);
    } catch (e) {
      const err = new Error(`could not add asset pack ${p.label} to reviewSubmission ${sub.id}: ${e.message.split('\n')[0]}`);
      err.stuckSubmissionId = sub.id;
      throw err;
    }
  }

  await api.patch(`/v1/reviewSubmissions/${sub.id}`, {
    data: { type: 'reviewSubmissions', id: sub.id, attributes: { submitted: true } },
  });
  log('submitted=true');
  return sub.id;
}

// version-level localization (description/keywords/promotionalText/whatsNew/marketingUrl/supportUrl)
// Exact-locale match only — falling back to "whatever locale exists" would
// push en-US copy into another language's listing (or pull it into the md).
export async function versionLocalization(api, versionId, locale = 'en-US') {
  const r = await api.get(`/v1/appStoreVersions/${versionId}/appStoreVersionLocalizations?limit=50`);
  return (r.data || []).find((l) => l.attributes.locale === locale) || null;
}
export async function patchVersionLocalization(api, locId, attrs) {
  return api.patch(`/v1/appStoreVersionLocalizations/${locId}`, {
    data: { type: 'appStoreVersionLocalizations', id: locId, attributes: attrs },
  });
}

// Every locale already on a version's draft — the "what's live" half of the
// localization coverage matrix.
export async function listVersionLocalizations(api, versionId) {
  const r = await api.get(`/v1/appStoreVersions/${versionId}/appStoreVersionLocalizations?limit=50`);
  return (r.data || []).map((l) => l.attributes.locale);
}

// Add a locale to a version's draft. ASC requires `description` and `keywords`
// on creation for a locale that doesn't exist yet; the caller is expected to
// pass a full field set, not a partial patch.
export async function createVersionLocalization(api, versionId, locale, attrs) {
  const r = await api.post('/v1/appStoreVersionLocalizations', {
    data: {
      type: 'appStoreVersionLocalizations',
      attributes: { ...attrs, locale },
      relationships: { appStoreVersion: { data: { type: 'appStoreVersions', id: versionId } } },
    },
  });
  return r.data;
}

// Find-or-create in one call. Returns { loc, created }.
export async function ensureVersionLocalization(api, versionId, locale, attrs) {
  const existing = await versionLocalization(api, versionId, locale);
  if (existing) return { loc: existing, created: false };
  const loc = await createVersionLocalization(api, versionId, locale, attrs);
  return { loc, created: true };
}

// app-level localization (name/subtitle/privacyPolicyUrl) via the editable
// appInfo. Exact-locale match only (see versionLocalization). By default only
// an EDITABLE appInfo qualifies — patching the live record's localization is
// either rejected or mutates the live listing. Pass { editableOnly: false }
// for read paths (meta-pull) that should fall back to the live appInfo.
export async function appInfoLocalization(api, appId, locale = 'en-US', { editableOnly = true } = {}) {
  const infos = await api.get(`/v1/apps/${appId}/appInfos?limit=10`);
  const info = (infos.data || []).find((i) => EDITABLE.has(i.attributes.appStoreState))
    || (editableOnly ? null : (infos.data || [])[0]);
  if (!info) return null;
  const r = await api.get(`/v1/appInfos/${info.id}/appInfoLocalizations?limit=50`);
  const loc = (r.data || []).find((l) => l.attributes.locale === locale) || null;
  return loc ? { infoId: info.id, loc } : null;
}
export async function patchAppInfoLocalization(api, locId, attrs) {
  return api.patch(`/v1/appInfoLocalizations/${locId}`, {
    data: { type: 'appInfoLocalizations', id: locId, attributes: attrs },
  });
}

// The editable appInfo record itself (not one of its localizations) — needed to
// CREATE a localization for a locale the listing doesn't have yet.
export async function editableAppInfo(api, appId, { editableOnly = true } = {}) {
  const infos = await api.get(`/v1/apps/${appId}/appInfos?limit=10`);
  return (infos.data || []).find((i) => EDITABLE.has(i.attributes.appStoreState))
    || (editableOnly ? null : (infos.data || [])[0])
    || null;
}

// Every locale already on the app-level listing.
export async function listAppInfoLocalizations(api, infoId) {
  const r = await api.get(`/v1/appInfos/${infoId}/appInfoLocalizations?limit=50`);
  return (r.data || []).map((l) => l.attributes.locale);
}

export async function createAppInfoLocalization(api, infoId, locale, attrs) {
  const r = await api.post('/v1/appInfoLocalizations', {
    data: {
      type: 'appInfoLocalizations',
      attributes: { ...attrs, locale },
      relationships: { appInfo: { data: { type: 'appInfos', id: infoId } } },
    },
  });
  return r.data;
}

// Find-or-create against the EDITABLE appInfo. Returns { infoId, loc, created }
// or null when there's no editable appInfo at all (never touches the live one).
export async function ensureAppInfoLocalization(api, appId, locale, attrs) {
  const info = await editableAppInfo(api, appId);
  if (!info) return null;
  const r = await api.get(`/v1/appInfos/${info.id}/appInfoLocalizations?limit=50`);
  const existing = (r.data || []).find((l) => l.attributes.locale === locale);
  if (existing) return { infoId: info.id, loc: existing, created: false };
  const loc = await createAppInfoLocalization(api, info.id, locale, attrs);
  return { infoId: info.id, loc, created: true };
}

// App Review details (per appStoreVersion): reviewer notes, contact info, and
// demo-account fields. Created on demand if the version doesn't have one yet.
export async function reviewDetail(api, versionId) {
  const r = await api.get(`/v1/appStoreVersions/${versionId}/appStoreReviewDetail`).catch(() => null);
  return r?.data || null;
}
export async function upsertReviewDetail(api, versionId, attrs) {
  const existing = await reviewDetail(api, versionId);
  if (existing) {
    return api.patch(`/v1/appStoreReviewDetails/${existing.id}`, {
      data: { type: 'appStoreReviewDetails', id: existing.id, attributes: attrs },
    });
  }
  return api.post('/v1/appStoreReviewDetails', {
    data: {
      type: 'appStoreReviewDetails',
      attributes: attrs,
      relationships: { appStoreVersion: { data: { type: 'appStoreVersions', id: versionId } } },
    },
  });
}

// ---- App Encryption Declarations (export compliance) ----------------------

export async function listEncryptionDeclarations(api, appId) {
  const r = await api.get(`/v1/appEncryptionDeclarations?filter[app]=${appId}&limit=50&fields[appEncryptionDeclarations]=appEncryptionDeclarationState,usesEncryption,exempt,containsProprietaryCryptography,containsThirdPartyCryptography,availableOnFrenchStore,createdDate`);
  return r.data || [];
}

export async function createEncryptionDeclaration(api, appId, attrs) {
  return api.post('/v1/appEncryptionDeclarations', {
    data: {
      type: 'appEncryptionDeclarations',
      attributes: attrs,
      relationships: { app: { data: { type: 'apps', id: appId } } },
    },
  });
}

export async function latestBuild(api, appId) {
  const r = await api.get(`/v1/builds?filter[app]=${appId}&sort=-uploadedDate&limit=1&fields[builds]=version,uploadedDate,processingState`);
  return r.data?.[0] || null;
}

export async function attachBuildToDeclaration(api, declarationId, buildId) {
  return api.post(`/v1/appEncryptionDeclarations/${declarationId}/relationships/builds`, {
    data: [{ type: 'builds', id: buildId }],
  });
}
