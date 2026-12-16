#!/usr/bin/env node
// Tacit skill tool.
//   node tacit.mjs check  <skill-folder>                     manifest + agent-readiness report
//   node tacit.mjs export <skill-folder> --format <format>   print the skill for a target AI/agent
// Formats: skill-md (Agent Skills standard), system-prompt (ChatGPT / any API), agents-md (AGENTS.md), mcp
import { readFileSync, readdirSync, lstatSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { analyze } from './lib/spec.js';
import { render, FORMATS } from './lib/adapters.js';

const [cmd, dirArg, ...rest] = process.argv.slice(2);
const flag = (name) => { const i = rest.indexOf(`--${name}`); return i >= 0 ? rest[i + 1] : undefined; };
if (!['check', 'export'].includes(cmd) || !dirArg) {
  console.error(`usage: node tacit.mjs check <skill-folder>\n       node tacit.mjs export <skill-folder> --format ${FORMATS.join('|')} [--author name] [--license id]`);
  process.exit(1);
}

const dir = resolve(dirArg);
const walk = (d) => readdirSync(d).flatMap((f) => {
  if (f.startsWith('.')) return [];
  const p = join(d, f);
  const st = lstatSync(p);
  return st.isSymbolicLink() ? [] : st.isDirectory() ? walk(p) : [p];
});
const skillMd = readFileSync(join(dir, 'SKILL.md'), 'utf8');
const files = walk(dir).map((f) => relative(dir, f)).filter((f) => f !== 'SKILL.md');
const refs = Object.fromEntries(files.filter((f) => f.endsWith('.md')).map((f) => [f, readFileSync(join(dir, f), 'utf8')]));
const manifest = analyze(skillMd, { files, meta: { author: flag('author'), license: flag('license') } });

if (cmd === 'check') {
  const { readiness } = manifest;
  console.log(`${manifest.name}: ${readiness.score}/100 (${readiness.level})`);
  for (const c of readiness.checks) console.log(`  ${c.ok ? '✓' : '✗'} ${c.id.padEnd(15)} ${c.note}`);
  console.log(`  needs: ${JSON.stringify(manifest.requires)}  triggers: ${manifest.triggers.join(' | ') || '(none found)'}`);
} else {
  process.stdout.write(render(flag('format') || 'system-prompt', manifest, skillMd, refs) + '\n');
}
