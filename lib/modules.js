// Loads the pack's modules from skills/, with brand.json filled in. Used by the server; build.js
// does the same for the downloadable zips.
import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import { join, dirname, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseFrontmatter } from './validate.js';
import { analyze } from './spec.js';
import { render } from './adapters.js';

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
export const brand = JSON.parse(readFileSync(join(ROOT, 'brand.json'), 'utf8'));
const vars = { BRAND: brand.brand, AUTHOR: brand.author, LINK: brand.link, VERSION: brand.version };
export const fill = (text) => text.replace(/\{\{(BRAND|AUTHOR|LINK|VERSION)\}\}/g, (_, k) => vars[k]);

const walk = (dir) => readdirSync(dir).flatMap((f) => {
  const p = join(dir, f);
  return statSync(p).isDirectory() ? walk(p) : [p];
});

export const BUILDER = 'skill-builder';

// { name: { name, description, skillMd, body, files, refs: { 'references/x.md': text } } }
export function loadPackModules() {
  const dir = join(ROOT, 'skills');
  const out = {};
  for (const name of readdirSync(dir).filter((f) => statSync(join(dir, f)).isDirectory())) {
    const metaFile = join(dir, name, 'meta.json');
    if (existsSync(metaFile) && JSON.parse(readFileSync(metaFile, 'utf8')).unlisted) continue; // not part of the paid pack
    const skillMd = fill(readFileSync(join(dir, name, 'SKILL.md'), 'utf8'));
    const { fm, body } = parseFrontmatter(skillMd);
    const files = walk(join(dir, name)).map((f) => relative(join(dir, name), f)).filter((f) => f !== 'SKILL.md' && f !== 'meta.json');
    const refs = {};
    for (const file of files.filter((f) => f.endsWith('.md'))) refs[file] = fill(readFileSync(join(dir, name, file), 'utf8'));
    out[name] = { name, description: fm.description, skillMd, body, files, refs };
  }
  return out;
}

// What start_module returns: the skill in the standard connector envelope (see lib/adapters.js).
export function activationText(mod, { author } = {}) {
  const manifest = analyze(mod.skillMd, { files: mod.files ?? Object.keys(mod.refs), meta: { author: author ?? brand.author } });
  return render('mcp', manifest, mod.skillMd, mod.refs);
}
