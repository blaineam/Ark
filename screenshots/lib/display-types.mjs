// display-types.mjs — App Store Connect screenshotDisplayType ⇄ pixel size.
//
// WHY: ASC validates a screenshot's pixel size against the display-type SLOT it
// was uploaded to, and it does so AFTER the upload — a 1320×2868 frame posted
// to APP_IPHONE_65 (which only takes 1284×2778 / 1242×2688) comes back as
// IMAGE_INCORRECT_DIMENSIONS and, worse, leaves the version stuck in
// STATE_ERROR.SCREENSHOT_UPLOADS_IN_PROGRESS so it cannot be submitted. The
// per-app conf label ("iphone-6.9|…|APP_IPHONE_65") was a convention from the
// days every Monkr canvas was 6.5″; canvases rendered at the 17 Pro Max's
// native 1320×2868 were rejected while 1284×2778 canvases
// passed by luck. So the type is now DERIVED from the framed PNG:
//   • size matches the configured label      → keep the label
//   • size matches a different type          → use it (caller logs the swap)
//   • size matches nothing Apple accepts     → refuse before uploading
//
// Sizes: Apple's App Store Connect screenshot specifications (2026-09). Rows
// list the native (portrait / landscape-for-Mac-TV) sizes; iPhone and iPad
// slots accept either orientation. Order matters where a size is shared:
// the FIRST type listed for a size wins when the configured label doesn't
// claim it (2048×2732 → the 13″ 3GEN slot before the 2nd-gen 12.9″ one).
import { open, readFile } from 'node:fs/promises';

const IPHONE = {
  APP_IPHONE_67: [[1320, 2868], [1290, 2796]],            // 6.9″ / 6.7″
  APP_IPHONE_65: [[1284, 2778], [1242, 2688]],            // 6.5″
  APP_IPHONE_61: [[1206, 2622], [1179, 2556], [1170, 2532]], // 6.3″ / 6.1″
  APP_IPHONE_58: [[1125, 2436]],                          // 5.8″
  APP_IPHONE_55: [[1242, 2208]],                          // 5.5″
  APP_IPHONE_47: [[750, 1334]],                           // 4.7″
  APP_IPHONE_40: [[640, 1136], [640, 1096]],              // 4″
  APP_IPHONE_35: [[640, 960], [640, 920]],                // 3.5″
  // iPhone Duo (live API 2026-10-12; the published OpenAPI spec 4.5.1 still lacks it):
  // one slot, either display — cover 1398×2034, inner 2007×2853, either orientation.
  APP_IPHONE_DUO: [[1398, 2034], [2007, 2853]],
};
const IPAD = {
  APP_IPAD_PRO_3GEN_129: [[2064, 2752], [2048, 2732]],    // 13″ / 12.9″ 3rd gen+
  APP_IPAD_PRO_3GEN_11: [[1668, 2388], [1640, 2360], [1488, 2266]], // 11″
  APP_IPAD_PRO_129: [[2048, 2732]],                       // 12.9″ 2nd gen
  APP_IPAD_105: [[1668, 2224]],                           // 10.5″
  APP_IPAD_97: [[1536, 2048], [1536, 2008], [768, 1024], [768, 1004]], // 9.7″
};
const OTHER = {
  APP_DESKTOP: [[1280, 800], [1440, 900], [2560, 1600], [2880, 1800]],
  APP_APPLE_TV: [[1920, 1080], [3840, 2160]],
  APP_APPLE_VISION_PRO: [[3840, 2160]],
  APP_WATCH_ULTRA: [[410, 502]],       // 49 mm (Monkr apple-watch-ultra-49mm)
  APP_WATCH_SERIES_10: [[416, 496]],   // 46 mm (Monkr apple-watch-series-10-46mm)
  APP_WATCH_SERIES_7: [[396, 484]],    // 45 mm
  APP_WATCH_SERIES_4: [[368, 448]],    // 44 mm
  APP_WATCH_SERIES_3: [[312, 390]],    // 42 mm
};
// iMessage slots take the same sizes as their app counterparts.
const IMESSAGE = Object.fromEntries(
  Object.entries({ ...IPHONE, ...IPAD })
    .filter(([t]) => !/APP_IPHONE_35/.test(t))
    .map(([t, sizes]) => [t.replace(/^APP_/, 'IMESSAGE_APP_'), sizes]),
);
export const DISPLAY_SIZES = Object.freeze({ ...IPHONE, ...IPAD, ...OTHER, ...IMESSAGE });

// ── device panels that are NOT App Store screenshot sizes ─────────────────
// A canvas rendered at a frame's native panel size matches no display type, and
// the generic advice ("re-render at an accepted size") is only right for SOME of
// these. For a folding iPhone it is actively wrong: App Store Connect has no
// folding display type at all, so there is no size to re-render to. Naming the
// panel turns a dead end into a decision.
//
// `fix` = the accepted canvas to use instead; null = there is none, the frame is
// marketing-only.
export const KNOWN_PANELS = {
  '2408x1506': { device: 'MacBook Neo native panel', fix: '2560\u00d71600 (APP_DESKTOP)' },
  '1668x2420': { device: 'iPad Pro (M5) 11\u2033 native panel', fix: '1668\u00d72388 (APP_IPAD_PRO_3GEN_11)' },
};

/**
 * Explain a size that matches no display type, when we recognise the panel.
 * Returns null for sizes we cannot name — the caller falls back to the generic
 * message.
 */
export function explainPanel(width, height) {
  const p = KNOWN_PANELS[`${width}x${height}`];
  if (!p) return null;
  if (p.folding) {
    return ` That is the ${p.device}. App Store Connect has no display type for a` +
      ' folding iPhone — its ScreenshotDisplayType enum stops at APP_IPHONE_67' +
      ' (checked 2026-09-10), so there is no size to re-render to and no slot to' +
      ' upload into. These frames are for marketing and web use only; do not add' +
      ' them to a screenshots conf.';
  }
  return ` That is the ${p.device}, not a screenshot size — set the canvas to ${p.fix} instead.`;
}

const eitherOrientation = (type) => /IPHONE|IPAD/.test(type);
export const family = (type) => (String(type || '').startsWith('IMESSAGE_') ? 'imessage' : 'app');
export const platformFor = (type) =>
  type === 'APP_DESKTOP' ? 'MAC_OS' : type === 'APP_APPLE_TV' ? 'TV_OS' : type === 'APP_APPLE_VISION_PRO' ? 'VISION_OS' : 'IOS';
export const fmt = (w, h) => `${w}×${h}`;

// Every display type that accepts w×h, in table (preference) order.
export function typesForSize(width, height) {
  const out = [];
  for (const [type, sizes] of Object.entries(DISPLAY_SIZES)) {
    const ok = sizes.some(([w, h]) => (w === width && h === height) || (eitherOrientation(type) && w === height && h === width));
    if (ok) out.push(type);
  }
  return out;
}

export function acceptedSizes(type) {
  const sizes = DISPLAY_SIZES[type];
  if (!sizes) return '(unknown display type)';
  return sizes.map(([w, h]) => fmt(w, h)).join(' / ') + (eitherOrientation(type) ? ' (either orientation)' : '');
}

// One image: keep the configured label when the size allows it, otherwise the
// first accepting type in the label's family (APP_ vs IMESSAGE_), else the
// first accepting type at all; `null` when nothing accepts the size.
export function resolveDisplayType(configured, width, height) {
  const candidates = typesForSize(width, height);
  if (!candidates.length) return { type: null, action: 'none', candidates };
  if (configured && candidates.includes(configured)) return { type: configured, action: 'keep', candidates };
  const fam = family(configured);
  const type = candidates.find((t) => family(t) === fam) || candidates[0];
  return { type, action: configured ? 'override' : 'detect', candidates };
}

export class DisplayTypeError extends Error {}

// PNG: 8-byte signature, then the IHDR chunk — width/height are the 4-byte
// big-endian ints at offsets 16 and 20. JPEG: walk the segment list to the
// first SOFn marker (FF C0…CF minus C4/C8/CC); height/width sit at +5/+7.
// No ImageMagick / sips: 24 bytes are enough for every framed PNG we upload.
export function parseImageSize(buf) {
  if (buf.length >= 24 && buf[0] === 0x89 && buf.toString('ascii', 1, 4) === 'PNG' && buf.toString('ascii', 12, 16) === 'IHDR') {
    return { format: 'png', width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  }
  if (buf.length >= 4 && buf[0] === 0xff && buf[1] === 0xd8) {
    let p = 2;
    while (p + 9 < buf.length) {
      if (buf[p] !== 0xff) { p++; continue; }
      const marker = buf[p + 1];
      if (marker === 0xff) { p++; continue; }               // fill bytes
      if (marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) { p += 2; continue; }
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        return { format: 'jpeg', width: buf.readUInt16BE(p + 7), height: buf.readUInt16BE(p + 5) };
      }
      p += 2 + buf.readUInt16BE(p + 2);
    }
    return null;
  }
  return null;
}

export async function readImageSize(path) {
  const fh = await open(path, 'r');
  try {
    const head = Buffer.alloc(32);
    const { bytesRead } = await fh.read(head, 0, 32, 0);
    const png = parseImageSize(head.subarray(0, bytesRead));
    if (png?.format === 'png') return png;
  } finally { await fh.close(); }
  const size = parseImageSize(await readFile(path));      // JPEG needs the segment walk
  if (!size) throw new DisplayTypeError(`${path}: not a PNG/JPEG I can size`);
  return size;
}

// A whole screenshot set: every file must resolve to the SAME display type.
// Returns { type, action, sizes: ["1320×2868", …], files: [{ file, width, height, type, action }] }.
// Throws DisplayTypeError (before any upload) when a file matches no slot or
// files disagree — that is the 20-minutes-later ASC rejection, moved up front.
export async function detectDisplayType(configured, files) {
  const results = [];
  for (const file of files) {
    const { width, height } = await readImageSize(file);
    const r = resolveDisplayType(configured, width, height);
    if (!r.type) {
      const panel = explainPanel(width, height);
      if (panel) {
        throw new DisplayTypeError(
          `${file} is ${fmt(width, height)} \u2014 no App Store display type accepts that size.${panel}`);
      }
      const hint = configured && DISPLAY_SIZES[configured]
        ? ` ${configured} takes ${acceptedSizes(configured)};`
        : '';
      throw new DisplayTypeError(
        `${file} is ${fmt(width, height)} — no App Store display type accepts that size.${hint}` +
        ` 6.9″ iPhone = ${acceptedSizes('APP_IPHONE_67')}, 6.5″ = ${acceptedSizes('APP_IPHONE_65')}.` +
        ' Re-render the frame at an accepted size before uploading.');
    }
    results.push({ file, width, height, ...r });
  }
  const types = [...new Set(results.map((r) => r.type))];
  if (types.length > 1) {
    throw new DisplayTypeError(
      `mixed display types in one set: ${results.map((r) => `${r.file.split('/').pop()}=${fmt(r.width, r.height)}→${r.type}`).join(', ')}` +
      ' — one screenshot set = one display type; split the images or re-render.');
  }
  const sizes = [...new Set(results.map((r) => fmt(r.width, r.height)))];
  const action = results.every((r) => r.action === 'keep') ? 'keep' : results[0]?.action || 'none';
  return { type: types[0] || null, action, sizes, files: results };
}
