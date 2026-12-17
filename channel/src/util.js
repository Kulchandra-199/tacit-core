// Small helpers: time, hashing, random secrets, entry codes, JSON responses. Web Crypto only, so the same code runs on
// Cloudflare Workers and on Node 22+.

export const MINUTE = 60_000;
export const DAY = 86_400_000;
export const nowIso = (now = Date.now()) => new Date(now).toISOString();

const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
export async function sha256(text) {
  return hex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
}

export function randomSecret(prefix, bytes = 32) {
  const b = crypto.getRandomValues(new Uint8Array(bytes));
  return prefix + btoa(String.fromCharCode(...b)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
export const newId = (prefix) => randomSecret(prefix, 12);

// Entry codes: 10 symbols, shown as XXXXX-XXXXX. The alphabet leaves out 0, O, 1, I and L so a code read aloud or
// copied by hand is not mistyped. That leaves 31 symbols (digits 2-9 and 23 letters): about 49.5 bits per code.
export const CODE_ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
export const CODE_LENGTH = 10;

export function newEntryCode() {
  const out = [];
  const n = CODE_ALPHABET.length;
  const limit = 256 - (256 % n); // rejection sampling: no symbol is more likely than another
  while (out.length < CODE_LENGTH) {
    for (const b of crypto.getRandomValues(new Uint8Array(16))) {
      if (b < limit && out.length < CODE_LENGTH) out.push(CODE_ALPHABET[b % n]);
    }
  }
  return `${out.slice(0, 5).join('')}-${out.slice(5).join('')}`;
}

// Upper-cases and drops spaces and dashes. Returns null when what is left cannot be a code.
export function normalizeCode(raw) {
  if (typeof raw !== 'string') return null;
  const s = raw.toUpperCase().replace(/[\s-]+/g, '');
  if (s.length !== CODE_LENGTH) return null;
  for (const c of s) if (!CODE_ALPHABET.includes(c)) return null;
  return s;
}

export const codeHash = (channelId, normalized) => sha256(`${channelId}:${normalized}`);

export const bearerOf = (request) => {
  const m = /^Bearer\s+(\S+)$/i.exec(request.headers.get('authorization') || '');
  return m ? m[1] : null;
};

export const clientIp = (request) =>
  request.headers.get('cf-connecting-ip') || request.headers.get('x-forwarded-for')?.split(',')[0].trim() || 'unknown';

export const json = (body, status = 200, extra = {}) => new Response(JSON.stringify(body), {
  status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...extra },
});

export async function readJson(request) {
  try { return await request.json(); } catch { return undefined; }
}

export const byteLength = (s) => new TextEncoder().encode(s).length;

export function cleanText(v, max) {
  if (typeof v !== 'string') return '';
  // Control characters (except tab and newline) are dropped; names and labels are single line.
  return v.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '').replace(/\s+/g, ' ').trim().slice(0, max);
}

export const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));

// In-memory fixed-window limiter per IP, the same budgets the tacitme host uses.
export const IP_LIMITS = {
  api: { limit: 120, windowMs: 60_000 },
  join: { limit: 20, windowMs: 3600_000 },
  create: { limit: 10, windowMs: 3600_000 }, // channels made with no owner token (options.openCreate)
  create_account: { limit: 60, windowMs: 3600_000 }, // channels made by an owner: a higher budget
};
export function ipLimiter(limits = IP_LIMITS, clock = Date.now) {
  const seen = new Map();
  return (ip, kind) => {
    const { limit, windowMs } = limits[kind] ?? limits.api;
    const key = `${kind}:${ip}`;
    const now = clock();
    const e = seen.get(key);
    if (!e || now - e.start >= windowMs) { seen.set(key, { start: now, n: 1 }); return true; }
    if (seen.size > 50_000) seen.clear(); // bounded memory under abuse
    e.n += 1;
    return e.n <= limit;
  };
}
