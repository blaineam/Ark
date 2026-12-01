// preview.mjs — read-only App Store Connect "what will be submitted" preview
// for the QA harness review sheet (qa/qa.mjs · GET /api/submit-preview).
//
// Pulls the LIVE draft for a staged release: per-locale version localizations
// (description, whatsNew, keywords, promotionalText, supportUrl, marketingUrl),
// the attached build + version state per platform, and every screenshot set
// with CDN thumbnail URLs. The localizations → appScreenshotSets →
// appScreenshots walk is the read path that previously lived only inside
// screenshots/asc-screenshots.mjs --download — import it from here instead of
// duplicating it. Everything in this module is GET-only; it can never mutate
// the draft.
import { makeToken, asc, resolveApp, versionByString, versionBuild } from './asc.mjs';
import { loadConfig, resolveKeyPath } from './config.mjs';

export const PLATFORMS = ['IOS', 'MAC_OS', 'TV_OS'];

// ASC screenshotDisplayType → human device-class name (UI labels).
// Unknown types fall back to the raw enum so nothing renders blank.
export const DEVICE_NAMES = {
  APP_IPHONE_67: 'iPhone 6.7″',
  APP_IPHONE_65: 'iPhone 6.5″',
  APP_IPHONE_61: 'iPhone 6.1″',
  APP_IPHONE_58: 'iPhone 5.8″',
  APP_IPHONE_55: 'iPhone 5.5″',
  APP_IPHONE_47: 'iPhone 4.7″',
  APP_IPHONE_40: 'iPhone 4″',
  APP_IPHONE_35: 'iPhone 3.5″',
  APP_IPAD_PRO_3GEN_129: 'iPad Pro 12.9″ (3rd gen)',
  APP_IPAD_PRO_3GEN_11: 'iPad Pro 11″',
  APP_IPAD_PRO_129: 'iPad Pro 12.9″',
  APP_IPAD_105: 'iPad 10.5″',
  APP_IPAD_97: 'iPad 9.7″',
  APP_DESKTOP: 'Mac',
  APP_APPLE_TV: 'Apple TV',
  APP_APPLE_VISION_PRO: 'Apple Vision Pro',
  APP_WATCH_ULTRA: 'Apple Watch Ultra',
  APP_WATCH_SERIES_10: 'Apple Watch Series 10',
  APP_WATCH_SERIES_7: 'Apple Watch Series 7',
  APP_WATCH_SERIES_4: 'Apple Watch Series 4',
  APP_WATCH_SERIES_3: 'Apple Watch Series 3',
};

// ASC imageAsset.templateUrl carries a literal `{w}x{h}bb.{f}` pattern —
// substitute dimensions + format to get a CDN URL. maxDim > 0 scales the
// native size down so {w}x{h} stays aspect-correct (e.g. 1290×2796 with
// maxDim 200 → 92x200bb.png); maxDim 0 (default) returns the full-size asset.
export function imageAssetUrl(asset, { maxDim = 0, format = 'png' } = {}) {
  if (!asset?.templateUrl) return null;
  let w = asset.width ?? 0, h = asset.height ?? 0;
  if (maxDim > 0 && w > 0 && h > 0) {
    const s = maxDim / Math.max(w, h);
    if (s < 1) { w = Math.max(1, Math.round(w * s)); h = Math.max(1, Math.round(h * s)); }
  }
  return asset.templateUrl.replace('{w}', w).replace('{h}', h).replace('{f}', format);
}

// Read-only: every localization of an appStoreVersion with its screenshot
// sets and raw appScreenshots records. `locale` narrows to one locale.
export async function versionScreenshotSets(api, versionId, { locale } = {}) {
  const locs = (await api.get(`/v1/appStoreVersions/${versionId}/appStoreVersionLocalizations?limit=50`)).data || [];
  const out = [];
  for (const loc of locs) {
    if (locale && loc.attributes.locale !== locale) continue;
    const sets = (await api.get(`/v1/appStoreVersionLocalizations/${loc.id}/appScreenshotSets?limit=50`)).data || [];
    const mapped = [];
    for (const set of sets) {
      const shots = (await api.get(`/v1/appScreenshotSets/${set.id}/appScreenshots?limit=50`)).data || [];
      mapped.push({ displayType: set.attributes.screenshotDisplayType, screenshots: shots });
    }
    out.push({ locale: loc.attributes.locale, attributes: loc.attributes, sets: mapped });
  }
  return out;
}

// The whole submit preview for one staged release. Setup/auth/app-resolution
// problems THROW (caller maps to a structured {error}); per-platform fetch
// problems degrade into `warnings` so a flaky corner never hides the rest.
export async function buildSubmitPreview({ rocketApp, releaseVersion }) {
  const cfg = await loadConfig();
  if (!cfg?.ascKeyId || !cfg?.ascIssuerId) throw new Error('rocket is not set up (run: rocket setup)');
  const appEntry = (cfg.apps || []).find((x) => x.name.toLowerCase() === String(rocketApp).toLowerCase());
  if (!appEntry) throw new Error(`unknown rocket app: ${rocketApp}`);
  const keyPath = resolveKeyPath(cfg);
  if (!keyPath) throw new Error('App Store Connect API key (.p8) not found — re-run `rocket setup`');
  const api = asc(await makeToken({ keyPath, keyId: cfg.ascKeyId, issuerId: cfg.ascIssuerId }));
  const rec = await resolveApp(api, appEntry.bundleId);
  if (!rec) throw new Error(`${appEntry.bundleId} not found in App Store Connect`);

  const warnings = [];
  const platforms = [];
  for (const plat of PLATFORMS) {
    let v = null;
    try { v = await versionByString(api, rec.id, plat, releaseVersion); }
    catch (e) { warnings.push(`${plat}: ${e.message}`); continue; }
    if (!v) continue;
    const entry = { platform: plat, appStoreState: v.attributes.appStoreState, build: null, locales: [] };
    try { entry.build = (await versionBuild(api, v.id))?.attributes?.version ?? null; }
    catch (e) { warnings.push(`${plat} build: ${e.message}`); }
    try {
      for (const L of await versionScreenshotSets(api, v.id)) {
        const at = L.attributes;
        entry.locales.push({
          locale: L.locale,
          whatsNew: at.whatsNew ?? null,
          description: at.description ?? null,
          keywords: at.keywords ?? null,
          promotionalText: at.promotionalText ?? null,
          supportUrl: at.supportUrl ?? null,
          marketingUrl: at.marketingUrl ?? null,
          screenshotSets: L.sets.map((s) => ({
            displayType: s.displayType,
            deviceName: DEVICE_NAMES[s.displayType] ?? s.displayType,
            count: s.screenshots.length,
            screenshots: s.screenshots.map((sc) => ({
              fileName: sc.attributes.fileName ?? null,
              width: sc.attributes.imageAsset?.width ?? null,
              height: sc.attributes.imageAsset?.height ?? null,
              thumbUrl: imageAssetUrl(sc.attributes.imageAsset, { maxDim: 200 }),
              fullUrl: imageAssetUrl(sc.attributes.imageAsset),
            })),
          })),
        });
      }
    } catch (e) { warnings.push(`${plat} localizations/screenshots: ${e.message}`); }
    platforms.push(entry);
  }
  if (!platforms.length) warnings.push(`no ${releaseVersion} version found on any platform in App Store Connect`);
  return { ascName: rec.attributes.name, bundleId: appEntry.bundleId, platforms, warnings };
}
