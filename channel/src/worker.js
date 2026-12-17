// Standalone Cloudflare Worker: channels on their own, with one D1 database (binding DB).
// Owners: the CHANNEL_OWNERS secret, a JSON object mapping the sha256 (hex) of each owner's token to their name:
//   {"3f1c...e9": "Sam", "a07b...42": "Alex"}
// Make a token and its hash with:  node channel/scripts/owner-token.mjs "Sam"
// The token is never stored anywhere on the server; only its hash is in the secret.
// CHANNEL_OPEN_CREATE = "1" also lets anyone create a channel with no owner token (the answer carries a new one).
// Those creates are limited per IP (CHANNEL_IP_CREATES_PER_HOUR, default 10) in each Worker isolate's memory only, so
// the limit is loose: add a Cloudflare rate-limiting rule on POST /hub/v1/channels for a hard one.

import { handleChannels, cleanupChannels } from './index.js';
import { bearerOf, sha256, json, IP_LIMITS, ipLimiter } from './util.js';

function owners(env) {
  try { return JSON.parse(env.CHANNEL_OWNERS || '{}'); } catch { return {}; }
}

export async function resolveOwnerFromEnv(request, env) {
  const bearer = bearerOf(request);
  if (!bearer) return null;
  const hash = await sha256(bearer);
  const name = owners(env)[hash];
  return typeof name === 'string' && name ? { ref: `key:${hash.slice(0, 16)}`, name } : null;
}

let createLimiter = null;
// Only the open-create budget is enforced here; the Worker leaves api and join traffic unthrottled, as before.
function limitCreates(env) {
  createLimiter ??= ipLimiter({ create: { limit: Number(env.CHANNEL_IP_CREATES_PER_HOUR) || IP_LIMITS.create.limit, windowMs: IP_LIMITS.create.windowMs } });
  return (ip, kind) => kind !== 'create' || createLimiter(ip, kind);
}

export default {
  async fetch(request, env, ctx) {
    const res = await handleChannels(request, env, {
      waitUntil: (p) => ctx?.waitUntil(p),
      resolveOwner: resolveOwnerFromEnv,
      ownerHint: 'On this host, owner tokens are set by the operator in the CHANNEL_OWNERS secret.',
      publicUrl: env.CHANNEL_PUBLIC_URL || undefined,
      openCreate: env.CHANNEL_OPEN_CREATE === '1',
      limitIp: limitCreates(env),
    });
    if (res) return res;
    const path = new URL(request.url).pathname;
    if (path === '/' || path === '') return Response.redirect(new URL('/hub/channels/join', request.url).toString(), 302);
    return json({ error: 'Not found.' }, 404);
  },
  async scheduled(_event, env, ctx) {
    ctx.waitUntil(cleanupChannels(env));
  },
};
