import * as appstorePublic from './appstore-public.mjs';
import * as asc from './asc.mjs';
import * as play from './play.mjs';
import * as subs from './subs.mjs';
import * as crashes from './crashes.mjs';
import * as organizer from './organizer.mjs';
import * as msstore from './msstore.mjs';
import * as cloudflare from './cloudflare.mjs';
import * as social from './social.mjs';
import * as mail from './mail.mjs';
import * as review from './review.mjs';
import * as soren from './soren.mjs';
import * as appgoblin from './appgoblin.mjs';
import * as coverage from './coverage.mjs';
import * as security from './security.mjs';
import * as audit from './audit.mjs';
import * as githubQa from './github-qa.mjs';
import * as githubRuns from './github-runs.mjs';

// Order matters on a cold start: the public lookup learns trackIds that ASC sales attribution uses.
export const COLLECTORS = [review, appstorePublic, asc, subs, play, crashes, organizer, msstore, cloudflare, social, mail, soren, appgoblin, coverage, audit, githubQa, githubRuns, security];
export const byName = (n) => COLLECTORS.find((c) => c.meta.name === n);
