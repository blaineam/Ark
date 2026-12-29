// Store-review replies: the length each store accepts, and the text you've typed but not posted yet.
// The dashboard and the server both import this file, so they never disagree about a limit.

// Google Play: "at most 350 characters" (developers.google.com/android-publisher/reply-to-reviews).
// Microsoft Store: 1,000 characters (learn.microsoft.com, "Respond to customer reviews").
// Apple publishes no limit for the App Store, so there is none here: its own error is shown instead.
export const REPLY_LIMIT = { play: 350, msstore: 1000 };

const count = (n) => Number(n).toLocaleString('en-US');

// The line under a reply box: { text, over }.
export function replyLength(store, text) {
  const n = String(text ?? '').trim().length, max = REPLY_LIMIT[store];
  if (!max) return { text: `${count(n)} character${n === 1 ? '' : 's'}`, over: false };
  return { text: n > max ? `${count(n)} of ${count(max)} characters, ${count(n - max)} too many` : `${count(n)} of ${count(max)} characters`, over: n > max };
}

// Typed text is kept in this browser until it's posted or cancelled, so a failed post, a refresh or a
// closed window loses nothing. `base` is the public reply it started from ('' for a new one): once that
// changes, the text has been posted or overtaken, and it isn't offered again.
const key = (id) => `hopps.reply:${id}`;
const store = () => { try { return globalThis.localStorage; } catch { return null; } };

export function savedReply(id, base = '', at = store()) {
  try {
    const s = JSON.parse(at.getItem(key(id)) || 'null');
    return s && s.base === (base || '') && typeof s.text === 'string' ? s.text : null;
  } catch { return null; }
}
export function saveReply(id, base, text, at = store()) {
  try {
    if (text === (base || '')) at.removeItem(key(id));
    else at.setItem(key(id), JSON.stringify({ base: base || '', text }));
  } catch { /* private mode, or storage is full: the box still works */ }
}
export function forgetReply(id, at = store()) { try { at.removeItem(key(id)); } catch { /* private mode */ } }
