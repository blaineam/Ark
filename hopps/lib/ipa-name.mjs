// An ad-hoc build's file name arrives in a replicated row and is joined onto a directory, so it
// must be a bare .ipa name. Its own module: both lib/mesh.mjs and lib/adhoc.mjs check it.
export const safeIpaName = (f) => typeof f === 'string' && /^[\w][\w.-]*\.ipa$/.test(f);
