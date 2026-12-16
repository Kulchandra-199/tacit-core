#!/usr/bin/env node
// PlacePrep connector: each buyer gets a private link (https://host/mcp/<token>) that they add to Claude
// (custom connector) or ChatGPT (connector). start_module hands the assistant a module's instructions.
//   pack link    -> every catalog skill except Skill Builder
//   builder link -> Skill Builder, plus saving the expert's own skills
//   class link   -> one expert's saved skills, shared with their users or students
import { createServer } from 'node:http';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import { brand, loadPackModules, activationText, BUILDER } from '../lib/modules.js';
import { validateModule, parseFrontmatter } from '../lib/validate.js';
import {
  getLink, useLink, LIMITS, classLinkFor, rotateClassLink, saveExpertModule, expertModules, deleteExpertModule,
} from './db.js';

const PORT = Number(process.env.PORT || 8787);
const BASE = (process.env.PUBLIC_URL || `http://localhost:${PORT}`).replace(/\/$/, '');
const PACK = loadPackModules();
const PRACTICE = Object.keys(PACK).filter((n) => n !== BUILDER);
const linkUrl = (token) => `${BASE}/mcp/${token}`;

const text = (t) => ({ content: [{ type: 'text', text: t }] });
const json = (o) => text(JSON.stringify(o, null, 2));
const fail = (t) => ({ content: [{ type: 'text', text: t }], isError: true });
const LIMIT_MSG = `This link has used its monthly limit of module sessions. It resets on the 1st; for more, visit ${brand.link}`;

// The modules a link can start: { name: { mod, author } }
function modulesFor(link) {
  const pack = (names) => Object.fromEntries(names.map((n) => [n, { mod: PACK[n], author: null }]));
  const own = (owner) => Object.fromEntries(expertModules(owner).map((r) => {
    const { body } = parseFrontmatter(r.skill_md);
    return [r.name, { mod: { name: r.name, description: r.description, skillMd: r.skill_md, body, refs: r.refs }, author: r.author }];
  }));
  if (link.kind === 'pack') return pack(PRACTICE);
  if (link.kind === 'builder') return { ...pack([BUILDER]), ...own(link.token) };
  return own(link.owner_token);
}

function buildServer(link) {
  const server = new McpServer({ name: brand.brand, version: brand.version }, {
    instructions: `${brand.brand} skills capture how experienced people do specific tasks. When the user's request matches `
      + `a skill (call list_modules if unsure), call start_module and follow the returned instructions for the rest of the `
      + `conversation or task.`,
  });

  server.registerTool('list_modules', {
    title: 'List skills',
    description: `List the ${brand.brand} skills available on this link, with what each one is for.`,
    inputSchema: {},
    annotations: { readOnlyHint: true },
  }, async () => {
    const mods = modulesFor(link);
    if (!Object.keys(mods).length) return text('No modules here yet. The expert who shared this link has not saved any.');
    return json(Object.values(mods).map(({ mod, author }) => ({ module: mod.name, by: author || brand.author, use_for: mod.description })));
  });

  server.registerTool('start_module', {
    title: 'Start a skill',
    description: 'Start a skill. Returns the instructions you must follow for the rest of the conversation or task. '
      + `Skills on this link: ${Object.keys(modulesFor(link)).join(', ') || 'none yet'}.`,
    inputSchema: { module: z.string().describe('Module name from list_modules, e.g. "case-interview-coach"') },
    annotations: { readOnlyHint: true },
  }, async ({ module }) => {
    const entry = modulesFor(link)[module.trim().toLowerCase()];
    if (!entry) return fail(`No module "${module}" on this link. Call list_modules to see what's available.`);
    if (!useLink(link)) return fail(LIMIT_MSG);
    return text(activationText(entry.mod, { author: entry.author }));
  });

  if (link.kind !== 'builder') return server;

  server.registerTool('save_module', {
    title: 'Save a module',
    description: 'Skill Builder: save (or update) the expert\'s finished module after they approve it. It is validated, '
      + 'then becomes available on the expert\'s class link for their students.',
    inputSchema: {
      skill_md: z.string().min(50).describe('Full SKILL.md text, starting with the --- name/description --- frontmatter'),
      references: z.record(z.string(), z.string()).optional()
        .describe('Reference files keyed by path, e.g. {"references/rubric.md": "...", "references/bank.md": "..."}'),
      author: z.string().min(1).max(80).describe('Name to credit as the module author'),
    },
  }, async ({ skill_md, references = {}, author }) => {
    const parsed = parseFrontmatter(skill_md);
    const name = parsed?.fm.name || '';
    const errors = validateModule(name, skill_md, { refs: references, strict: true });
    if (name === BUILDER || PACK[name]) errors.push(`"${name}" is a ${brand.brand} module name; choose another`);
    if (errors.length) return fail('Not saved. Fix these and call save_module again:\n- ' + errors.join('\n- '));
    if (!useLink(link)) return fail(LIMIT_MSG);
    saveExpertModule(link.token, { name, description: parsed.fm.description, skill_md, refs: references, author });
    return json({
      saved: name,
      class_link: linkUrl(classLinkFor(link.token).token),
      tell_the_expert: 'Share the class link with your students. They add it in Claude (Settings → Connectors → Add custom '
        + 'connector) or ChatGPT (Settings → Connectors) and say "start ' + name + '". You can test it here with start_module.',
    });
  });

  server.registerTool('my_modules', {
    title: 'My modules',
    description: 'Skill Builder: list the expert\'s saved modules and their class link.',
    inputSchema: {},
    annotations: { readOnlyHint: true },
  }, async () => json({
    modules: expertModules(link.token).map((m) => ({ module: m.name, author: m.author, updated: m.updated_at })),
    class_link: linkUrl(classLinkFor(link.token).token),
    class_link_limit: `${LIMITS.class} module sessions per month, shared by everyone using the class link`,
  }));

  server.registerTool('delete_module', {
    title: 'Delete a module',
    description: 'Skill Builder: permanently delete one of the expert\'s saved modules. Confirm with them first.',
    inputSchema: { module: z.string() },
    annotations: { destructiveHint: true },
  }, async ({ module }) => json({ deleted: deleteExpertModule(link.token, module) }));

  server.registerTool('new_class_link', {
    title: 'Replace class link',
    description: 'Skill Builder: replace the class link (the old one stops working). Use if it was shared too widely.',
    inputSchema: {},
    annotations: { destructiveHint: true },
  }, async () => json({ class_link: linkUrl(rotateClassLink(link.token).token), old_link: 'stopped working' }));

  return server;
}

const send = (res, status, body, type = 'application/json') => {
  res.writeHead(status, { 'content-type': type }).end(typeof body === 'string' ? body : JSON.stringify(body));
};
const rpcError = (res, status, message) => send(res, status, { jsonrpc: '2.0', error: { code: -32001, message }, id: null });

async function readJson(req) {
  let raw = '';
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > 1_000_000) throw new Error('too large');
  }
  return raw ? JSON.parse(raw) : undefined;
}

createServer(async (req, res) => {
  const path = new URL(req.url, BASE).pathname;
  if (path === '/health') return send(res, 200, { ok: true });

  const m = path.match(/^\/mcp\/([A-Za-z0-9_-]{10,64})\/?$/);
  if (!m) return send(res, 404, { error: 'not found' });
  const link = getLink(m[1]);
  if (!link || link.revoked) return rpcError(res, 404, `This ${brand.brand} link is not valid. Get a new one at ${brand.link}`);
  // Stateless server: no sessions, so there's no SSE stream to open or session to delete.
  if (req.method !== 'POST') return rpcError(res, 405, 'Method not allowed');

  let body;
  try { body = await readJson(req); } catch { return rpcError(res, 400, 'Invalid JSON body'); }
  const server = buildServer(link);
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.on('close', () => { transport.close(); server.close(); });
  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, body);
  } catch (err) {
    console.error(err);
    if (!res.headersSent) rpcError(res, 500, 'Internal error');
  }
}).listen(PORT, () => console.log(`${brand.brand} connector on ${BASE}  (links: ${BASE}/mcp/<token>)`));
