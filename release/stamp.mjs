#!/usr/bin/env node
// Used by stamp/action.yml: the tag's number goes into the project's own files, in this checkout only.
import { existsSync } from 'node:fs';
import { channelOf } from './channel.mjs';
import { readConfig } from './config.mjs';
import { writeVersion } from './version.mjs';

const { REF, PREFIX = 'v', COUNTER } = process.env;
try {
  const c = channelOf(REF, { prefix: PREFIX, counter: COUNTER === 'true' });
  if (c.channel === 'none') console.log('Not a release tag: the project keeps its own version.');
  else {
    if (!existsSync('.release.json')) throw new Error('no .release.json here, so nothing says where the version is written');
    const core = c.core.replace(/-\d+$/, ''), files = writeVersion('.', readConfig('.', c.prefix).versions ?? [], core);
    console.log(files.length ? `${core} written to ${files.join(', ')}` : `The project already says ${core}.`);
  }
} catch (e) { console.error(`::error title=Version::${e.message}`); process.exit(1); }
