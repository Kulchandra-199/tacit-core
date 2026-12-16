// Standalone Cloudflare Worker: channels on their own, with one D1 database (binding DB).
// Owners: the CHANNEL_OWNERS secret, a JSON object mapping the sha256 (hex) of each owner's token to their name:
//   {"3f1c...e9": "Sam", "a07b...42": "Alex"}
// Make a token and its hash with:  node channel/scripts/owner-token.mjs "Sam"
// The token is never stored anywhere on the server; only its hash is in the secret.

import { handleChannels, cleanupChannels } from './index.js';
import { bearerOf, sha256, json } from './util.js';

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

export default {
  async fetch(request, env) {
    const res = await handleChannels(request, env, {
      resolveOwner: resolveOwnerFromEnv,
      ownerHint: 'On this host, owner tokens are set by the operator in the CHANNEL_OWNERS secret.',
      publicUrl: env.CHANNEL_PUBLIC_URL || undefined,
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
