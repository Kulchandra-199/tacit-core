#!/usr/bin/env node
// Builds dist/: fills {{BRAND}} {{AUTHOR}} {{LINK}} {{VERSION}} into every skill, validates it,
// and zips each skill separately (Claude uploads one skill per zip) plus a pack zip of those zips.
import { readFileSync, writeFileSync, readdirSync, statSync, mkdirSync, rmSync, cpSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { validateModule } from './lib/validate.js';

const ROOT = dirname(fileURLToPath(import.meta.url));
const SRC = join(ROOT, 'skills');
const DIST = join(ROOT, 'dist');
const brand = JSON.parse(readFileSync(join(ROOT, 'brand.json'), 'utf8'));
const vars = { BRAND: brand.brand, AUTHOR: brand.author, LINK: brand.link, VERSION: brand.version };

const fill = (text) => text.replace(/\{\{(BRAND|AUTHOR|LINK|VERSION)\}\}/g, (_, k) => vars[k]);
const walk = (dir) => readdirSync(dir).flatMap((f) => {
  const p = join(dir, f);
  return statSync(p).isDirectory() ? walk(p) : [p];
});

const validate = (name, skillMd) => validateModule(name, skillMd).map((e) => `${name}: ${e}`);

rmSync(DIST, { recursive: true, force: true });
mkdirSync(join(DIST, 'skills'), { recursive: true });

const errors = [];
const built = [];
for (const name of readdirSync(SRC).filter((f) => statSync(join(SRC, f)).isDirectory())) {
  const out = join(DIST, 'skills', name);
  cpSync(join(SRC, name), out, { recursive: true, filter: (p) => !/__pycache__|\.DS_Store$|meta\.json$/.test(p) });
  for (const file of walk(out).filter((f) => /\.(md|txt|py)$/.test(f))) {
    writeFileSync(file, fill(readFileSync(file, 'utf8')));
  }
  errors.push(...validate(name, readFileSync(join(out, 'SKILL.md'), 'utf8')));
  built.push(name);
}

if (errors.length) {
  console.error('Build failed:\n  ' + errors.join('\n  '));
  process.exit(1);
}

for (const name of built) {
  execFileSync('zip', ['-qr', join(DIST, `${name}.zip`), name], { cwd: join(DIST, 'skills') });
}
// Two products: the student pack (install guide + one zip per practice module) and Skill Builder,
// which is sold separately to teachers and experts.
const practice = built.filter((n) => n !== 'skill-builder');
writeFileSync(join(DIST, 'README.md'), fill(readFileSync(join(ROOT, 'BUYER-README.md'), 'utf8')));
execFileSync('zip', ['-q', `${brand.brand}-pack-v${brand.version}.zip`, 'README.md', ...practice.map((n) => `${n}.zip`)], { cwd: DIST });
execFileSync('cp', ['skill-builder.zip', `${brand.brand}-skill-builder-v${brand.version}.zip`], { cwd: DIST });

if (brand.link.includes('example.com')) console.warn('Warning: brand.json "link" is still the example.com placeholder.');
console.log(`Built ${built.length} skills -> dist/\n  ` + built.map((n) => `${n}.zip`).join('\n  '));
