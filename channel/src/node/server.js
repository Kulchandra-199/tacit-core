// Self-host: channels on Node 22.5+ with a SQLite file, no Cloudflare needed. Same routes and code as the Worker.
//
//   CHANNEL_OWNERS='{"<sha256 of owner token>":"Sam"}' node src/node/server.js
//
// Settings (environment variables):
//   PORT                 listen port (default 8787)          HOST  listen address (default 0.0.0.0)
//   CHANNEL_DB           SQLite file (default ./data/channels.sqlite; the Docker image uses /data/channels.sqlite)
//   CHANNEL_OWNERS       JSON object: sha256(owner token) -> owner name  (make one: node scripts/owner-token.mjs "Name")
//   CHANNEL_OWNERS_FILE  or a path to a file holding that JSON (for Docker secrets)
//   CHANNEL_PUBLIC_URL   the public https address, used in instructions (default: the request's own origin)
//   CHANNEL_IP_API_PER_MINUTE / CHANNEL_IP_JOINS_PER_HOUR   per-IP limits (default 120 and 20)
//   CHANNEL_OPEN_CREATE  "1" lets anyone create a channel with no owner token (the answer carries a new owner token)
//   CHANNEL_IP_CREATES_PER_HOUR   per-IP limit on those no-account creates (default 10)
//   TRUST_PROXY          "1" when a reverse proxy (Caddy, nginx, cloudflared) sits in front: client IPs are then read
//                        from CF-Connecting-IP / X-Forwarded-For. Otherwise those headers are dropped.
//
// TLS is not handled here: put Caddy (default), nginx or a Cloudflare Tunnel in front (see deploy/).

import { createServer } from 'node:http';
import { readFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { handleChannels, cleanupChannels, LIMITS } from '../index.js';
import { resolveOwnerFromEnv } from '../worker.js';
import { SqliteD1 } from './d1.js';
import { IP_LIMITS, ipLimiter } from '../util.js';

export { IP_LIMITS, ipLimiter };

const MAX_BODY = 64 * 1024;

function readOwners(env) {
  if (env.CHANNEL_OWNERS_FILE) return readFileSync(env.CHANNEL_OWNERS_FILE, 'utf8').trim();
  return env.CHANNEL_OWNERS || '{}';
}

// Builds the request handler. Exported for tests: startServer({ env, db }) returns { server, url, close }.
export function makeHandler({ env, db, trustProxy, publicUrl, limitIp = selfHostLimiter(ipLimiter()), extra = {} }) {
  const ownersEnv = { CHANNEL_OWNERS: readOwners(env) };
  return async (req, res) => {
    try {
      if (req.url === '/healthz') { res.writeHead(200, { 'content-type': 'text/plain' }).end('ok'); return; }
      const chunks = [];
      let size = 0;
      for await (const c of req) {
        size += c.length;
        if (size > MAX_BODY) { res.writeHead(413, { 'content-type': 'application/json' }).end('{"error":"Request body too large."}'); return; }
        chunks.push(c);
      }
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) if (v !== undefined) headers.set(k, Array.isArray(v) ? v.join(', ') : v);
      if (!trustProxy) { headers.delete('cf-connecting-ip'); headers.delete('x-forwarded-for'); }
      if (!headers.has('cf-connecting-ip') && !headers.has('x-forwarded-for')) headers.set('x-forwarded-for', req.socket.remoteAddress || 'unknown');
      const proto = trustProxy && headers.get('x-forwarded-proto') === 'https' ? 'https' : 'http';
      const url = new URL(req.url, `${proto}://${headers.get('host') || 'localhost'}`);
      const body = chunks.length && req.method !== 'GET' && req.method !== 'HEAD' ? Buffer.concat(chunks) : undefined;
      const request = new Request(url, { method: req.method, headers, body });

      let response = await handleChannels(request, { DB: db, ...ownersEnv }, {
        db, resolveOwner: resolveOwnerFromEnv, limitIp, publicUrl, openCreate: env.CHANNEL_OPEN_CREATE === '1',
        ownerHint: 'On this host, owner tokens are set by the operator in CHANNEL_OWNERS.', ...extra,
      });
      if (!response) {
        response = url.pathname === '/'
          ? new Response(null, { status: 302, headers: { location: '/hub/channels/join' } })
          : new Response('{"error":"Not found."}', { status: 404, headers: { 'content-type': 'application/json' } });
      }
      const out = {};
      response.headers.forEach((v, k) => { out[k] = v; });
      res.writeHead(response.status, out);
      res.end(req.method === 'HEAD' ? undefined : Buffer.from(await response.arrayBuffer()));
    } catch (e) {
      console.log(`[channels] node adapter error: ${e?.stack || e}`);
      if (!res.headersSent) res.writeHead(500, { 'content-type': 'application/json' });
      res.end('{"error":"Something went wrong on our side. Try again."}');
    }
  };
}

// Owners here are tokens the operator issued (CHANNEL_OWNERS), so their creates are not limited per IP (kind
// create_account); the per-owner channel cap still applies. No-account creates (kind create) keep their budget.
const selfHostLimiter = (limit) => (ip, kind) => kind === 'create_account' || limit(ip, kind);

export async function startServer({ env = process.env, db, port, host, extra } = {}) {
  if (!db) {
    const file = resolve(env.CHANNEL_DB || './data/channels.sqlite');
    mkdirSync(dirname(file), { recursive: true });
    db = new SqliteD1(file);
  }
  const applied = db.migrate();
  if (applied.length) console.log(`[channels] applied migrations: ${applied.join(', ')}`);
  const limits = {
    api: { limit: Number(env.CHANNEL_IP_API_PER_MINUTE) || IP_LIMITS.api.limit, windowMs: IP_LIMITS.api.windowMs },
    join: { limit: Number(env.CHANNEL_IP_JOINS_PER_HOUR) || IP_LIMITS.join.limit, windowMs: IP_LIMITS.join.windowMs },
    create: { limit: Number(env.CHANNEL_IP_CREATES_PER_HOUR) || IP_LIMITS.create.limit, windowMs: IP_LIMITS.create.windowMs },
  };
  const handler = makeHandler({ env, db, trustProxy: env.TRUST_PROXY === '1', publicUrl: env.CHANNEL_PUBLIC_URL || undefined, limitIp: selfHostLimiter(ipLimiter(limits)), extra });
  // Requests still running (a long-poll can wait up to LIMITS.maxWaitS) finish before close() shuts the database.
  const inflight = new Set();
  const server = createServer((req, res) => {
    const p = handler(req, res);
    inflight.add(p);
    p.finally(() => inflight.delete(p));
  });
  // Long-polls hold a request for up to LIMITS.maxWaitS seconds; keep sockets open a little longer than that.
  server.requestTimeout = (LIMITS.maxWaitS + 35) * 1000;
  server.keepAliveTimeout = 65_000;
  const cleanup = () => cleanupChannels({ DB: db }).catch((e) => console.log(`[channels] cleanup failed: ${e?.message || e}`));
  await cleanup();
  const timer = setInterval(cleanup, 3600_000); // hourly: the 24-hour message limit
  timer.unref();
  await new Promise((ok) => server.listen(port ?? Number(env.PORT || 8787), host ?? env.HOST ?? '0.0.0.0', ok));
  const { port: p } = server.address();
  const close = () => new Promise((ok) => { clearInterval(timer); server.closeAllConnections?.(); server.close(async () => { await Promise.allSettled([...inflight]); db.close?.(); ok(); }); });
  return { server, db, url: `http://127.0.0.1:${p}`, close };
}

// Run directly: node src/node/server.js
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { url, close } = await startServer();
  console.log(`[channels] listening on ${url} (database ${process.env.CHANNEL_DB || './data/channels.sqlite'})`);
  for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => close().then(() => process.exit(0)));
}
