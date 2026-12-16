// One set of module rules, used by build.js (pack modules) and the server's save_module (expert modules).
// skills/skill-builder/scripts/validate.py mirrors these for experts working offline.

export function parseFrontmatter(skillMd) {
  const m = skillMd.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
  if (!m) return null;
  // Top-level keys only; handles YAML folded/literal blocks (`description: >`) and quoted values.
  const lines = m[1].split(/\r?\n/);
  const fm = {};
  for (let i = 0; i < lines.length; i++) {
    const kv = lines[i].match(/^([A-Za-z_-]+):\s*(.*)$/);
    if (!kv) continue;
    let [, key, val] = kv;
    if (/^[>|][-+]?$/.test(val.trim())) {
      const block = [];
      while (i + 1 < lines.length && /^\s+\S|^\s*$/.test(lines[i + 1])) block.push(lines[++i].trim());
      val = block.join(' ').trim();
    }
    fm[key] = val.trim().replace(/^"(.*)"$|^'(.*)'$/, '$1$2');
  }
  return { fm, body: skillMd.slice(m[0].length) };
}

// strict: also reject unfilled template text like <expert name>; used for expert submissions.
export function validateModule(name, skillMd, { refs = {}, strict = false } = {}) {
  const errors = [];
  const parsed = parseFrontmatter(skillMd);
  if (!parsed) return ['SKILL.md must start with a --- frontmatter --- block containing name and description'];
  const { fm } = parsed;
  if (fm.name !== name) errors.push(`frontmatter name "${fm.name}" must equal the module name "${name}"`);
  if (!/^[a-z0-9-]{1,64}$/.test(fm.name || '')) errors.push('name must be lowercase letters, digits and hyphens (max 64)');
  if (!fm.description || fm.description.length > 1024) errors.push('description is required, max 1024 characters');
  if (skillMd.split('\n').length > 500) errors.push('SKILL.md is over 500 lines; move detail into references/');

  const texts = { 'SKILL.md': skillMd, ...refs };
  for (const [file, text] of Object.entries(texts)) {
    if (/\{\{\w+\}\}/.test(text)) errors.push(`${file}: unfilled {{placeholder}} left in`);
    if (strict && /<(module-name|skill-name|expert name|brand|question|Stage name|Step|Dimension \d)[^>]*>/.test(text)) {
      errors.push(`${file}: template placeholder left in`);
    }
  }
  for (const ref of skillMd.match(/`references\/[^`]+`/g) || []) {
    const path = ref.slice(1, -1);
    if (strict && !(path in refs)) errors.push(`SKILL.md mentions ${path} but that file was not provided`);
  }
  return errors;
}
