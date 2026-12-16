#!/usr/bin/env node
// Issue and manage connector links. Run after each sale:
//   npm run keys -- add pack "buyer@email.com / order 1042"
//   npm run keys -- add builder "Expert name"
//   npm run keys -- list
//   npm run keys -- revoke <token>
import { createLink, listLinks, revokeLink, LIMITS } from './db.js';

const BASE = (process.env.PUBLIC_URL || `http://localhost:${process.env.PORT || 8787}`).replace(/\/$/, '');
const url = (token) => `${BASE}/mcp/${token}`;
const [cmd, ...args] = process.argv.slice(2);

if (cmd === 'add' && ['pack', 'builder'].includes(args[0])) {
  const link = createLink(args[0], args.slice(1).join(' ') || null);
  console.log(`${link.kind} link for ${link.label || '(no label)'}:\n${url(link.token)}`);
} else if (cmd === 'list') {
  for (const l of listLinks()) {
    const state = l.revoked ? 'REVOKED' : `${l.uses}/${LIMITS[l.kind]} this month (${l.month || 'unused'})`;
    console.log(`${l.kind.padEnd(7)} ${state.padEnd(32)} ${l.label || (l.owner_token ? `class of ${l.owner_token}` : '')}\n        ${url(l.token)}`);
  }
} else if (cmd === 'revoke' && args[0]) {
  console.log(revokeLink(args[0].split('/').pop()) ? 'Revoked.' : 'No such token.');
} else {
  console.log('usage: admin.js add pack|builder "<label>" | list | revoke <token-or-url>');
  process.exit(1);
}
