// End-to-end over real HTTP with the official MCP client: pack link, builder link saving a module,
// class link serving it, limits, and revocation. Uses its own database and port.
import { spawn } from 'node:child_process';
import { rmSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const dir = mkdtempSync(join(tmpdir(), 'placeprep-test-'));
process.env.PLACEPREP_DB = join(dir, 'test.db');
process.env.PORT = '8799';
process.env.LIMIT_PACK = '3';
const BASE = 'http://localhost:8799';
const { createLink, revokeLink } = await import('../server/db.js');

const proc = spawn(process.execPath, ['server/server.js'], { env: process.env, stdio: ['ignore', 'pipe', 'inherit'] });
await new Promise((ok) => proc.stdout.once('data', ok));

async function connect(token) {
  const client = new Client({ name: 'smoke', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${BASE}/mcp/${token}`)));
  return client;
}
const call = async (c, name, args = {}) => {
  const r = await c.callTool({ name, arguments: args });
  return { text: r.content[0].text, isError: !!r.isError };
};

try {
  // Student pack link
  const pack = createLink('pack', 'student@test');
  const s = await connect(pack.token);
  const tools = (await s.listTools()).tools.map((t) => t.name);
  assert.deepEqual(tools.sort(), ['list_modules', 'start_module']);
  const list = JSON.parse((await call(s, 'list_modules')).text);
  assert.equal(list.length, 16);
  assert.ok(!list.some((m) => m.module === 'skill-builder'), 'builder not in pack');
  const started = await call(s, 'start_module', { module: 'case-interview-coach' });
  assert.ok(started.text.includes('SKILL STARTED: case-interview-coach'));
  assert.ok(started.text.includes('references/case-bank.md') && started.text.includes('Chai chain'));
  assert.ok(!/\{\{\w+\}\}/.test(started.text), 'brand placeholders filled');
  assert.ok((await call(s, 'start_module', { module: 'skill-builder' })).isError, 'student cannot start builder');
  await call(s, 'start_module', { module: 'gd-simulator' });
  await call(s, 'start_module', { module: 'guesstimate-drill' });
  const over = await call(s, 'start_module', { module: 'mock-interview' });
  assert.ok(over.isError && over.text.includes('monthly limit'), 'monthly limit enforced');
  console.log('pack link: 16 skills, activation text, limit ok');

  // Expert builder link: save a module, get a class link
  const builder = createLink('builder', 'Major Lee (retd)');
  const b = await connect(builder.token);
  assert.ok((await b.listTools()).tools.some((t) => t.name === 'save_module'));
  const sb = (await call(b, 'start_module', { module: 'skill-builder' })).text;
  assert.ok(sb.includes('Skill Builder') && sb.includes('templates/work-skill.template.md'), 'builder gets its templates');
  const bad = await call(b, 'save_module', { skill_md: '---\nname: <module-name>\ndescription: x\n---\nTemplate text here, not filled in at all yet.', author: 'Lee' });
  assert.ok(bad.isError, 'invalid module rejected');
  const skill = `---\nname: ssb-interview-coach\ndescription: Mock SSB personal interview for defence aspirants, scored on consistency. Use when the user says "SSB interview" or "mock IO interview".\n---\n\n# SSB Interview Coach\n\nYou are an SSB interviewing officer. Use \`references/bank.md\`.\n\n## Scorecard\nScore consistency 1-10.\n`;
  const saved = await call(b, 'save_module', { skill_md: skill, references: { 'references/bank.md': '1. Tell me about your PIQ.' }, author: 'Major Lee (retd)' });
  assert.ok(!saved.isError, saved.text);
  const classUrl = JSON.parse(saved.text).class_link;
  assert.ok(classUrl.startsWith(`${BASE}/mcp/c_`));
  const clash = await call(b, 'save_module', { skill_md: skill.replace(/ssb-interview-coach/g, 'gd-simulator'), author: 'x' });
  assert.ok(clash.isError, 'cannot overwrite pack module names');
  console.log('builder link: validation, save, class link ok');

  // Student of that expert uses the class link
  const c = await connect(classUrl.split('/').pop());
  const classList = JSON.parse((await call(c, 'list_modules')).text);
  assert.deepEqual(classList.map((m) => m.module), ['ssb-interview-coach']);
  assert.equal(classList[0].by, 'Major Lee (retd)');
  const ssb = await call(c, 'start_module', { module: 'ssb-interview-coach' });
  assert.ok(ssb.text.includes('SSB interviewing officer') && ssb.text.includes('Tell me about your PIQ'));
  assert.ok((await call(c, 'start_module', { module: 'case-interview-coach' })).isError, 'class link only has expert modules');
  assert.ok(!(await c.listTools()).tools.some((t) => t.name === 'save_module'), 'students cannot save');
  console.log('class link: serves only the expert module ok');

  // Rotating the class link kills the old one; revoking a pack link kills it
  const rotated = JSON.parse((await call(b, 'new_class_link')).text).class_link;
  assert.notEqual(rotated, classUrl);
  await assert.rejects(connect(classUrl.split('/').pop()), 'old class link rejected');
  revokeLink(pack.token);
  await assert.rejects(connect(pack.token), 'revoked pack link rejected');
  console.log('rotation and revocation ok');

  console.log('ALL CHECKS PASSED');
} finally {
  proc.kill();
  rmSync(dir, { recursive: true, force: true });
}
process.exit(0);
