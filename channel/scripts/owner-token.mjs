// Makes an owner token for a standalone deployment and prints the CHANNEL_OWNERS entry for it.
// Usage: node channel/scripts/owner-token.mjs "Your name"
// Give the token to the owner privately. Put only the JSON entry (hash -> name) in the CHANNEL_OWNERS secret.
import { randomSecret, sha256 } from '../src/util.js';

const name = process.argv.slice(2).join(' ').trim();
if (!name) { console.error('Usage: node channel/scripts/owner-token.mjs "Your name"'); process.exit(1); }
const token = randomSecret('own_');
console.log(`Owner token for ${name} (shown once, keep it private):\n  ${token}\n`);
console.log(`CHANNEL_OWNERS entry (merge into the JSON object):\n  ${JSON.stringify({ [await sha256(token)]: name })}`);
