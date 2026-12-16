// Render any skill (manifest from spec.js + its text) into the shape a given AI or agent expects.
// The skill's own instructions are never rewritten: adapters only add a standard envelope
// (what it is, who made it, what it needs, how to use it) and inline its reference files where needed.
import { parseFrontmatter } from './validate.js';

export const FORMATS = ['skill-md', 'system-prompt', 'agents-md', 'mcp'];

const credit = (m) =>
  [m.author && `by ${m.author}`, m.license && `licence ${m.license}`, m.source && `source ${m.source}`].filter(Boolean).join(' · ');

const needs = (m) => {
  const r = [];
  if (m.requires.code_execution) r.push('code execution');
  if (m.requires.web) r.push('web access');
  if (m.requires.files) r.push('files from the user');
  if (m.requires.tools.length) r.push(`tools: ${m.requires.tools.join(', ')}`);
  return r.length ? r.join(', ') : 'nothing beyond the conversation';
};

const inlineRefs = (refs) =>
  Object.entries(refs)
    .map(([path, text]) => `\n\n----- ${path} (reference material: use it, don't paste it to the user) -----\n\n${text}`)
    .join('');

/**
 * @param {string} format  one of FORMATS
 * @param {object} manifest  from analyze()
 * @param {string} skillMd   the original SKILL.md
 * @param {object} refs      { "references/x.md": text } text files to ship with it
 */
export function render(format, manifest, skillMd, refs = {}) {
  const body = parseFrontmatter(skillMd)?.body ?? skillMd;
  const m = manifest;
  const envelope = `Skill: ${m.name} (${m.spec}, version ${m.version})${credit(m) ? `\nCredit: ${credit(m)}` : ''}
Use when: ${m.description}
Needs: ${needs(m)}`;

  switch (format) {
    // The open Agent Skills format: standard frontmatter plus a metadata block; body untouched.
    case 'skill-md': {
      const meta = { spec: m.spec, version: m.version, author: m.author, source: m.source, readiness: m.readiness.score };
      const lines = Object.entries(meta).filter(([, v]) => v != null).map(([k, v]) => `  ${k}: "${String(v).replace(/"/g, "'")}"`);
      return `---\nname: ${m.name}\ndescription: ${m.description}\n${m.license ? `license: ${m.license}\n` : ''}metadata:\n${lines.join('\n')}\n---\n${body}`;
    }
    // For ChatGPT, Custom GPTs, any chat API: one self-contained system prompt.
    case 'system-prompt':
      return `${envelope}

Follow the skill below for this conversation. Start with its first step. If something it needs isn't
available (${needs(m)}), say so plainly and continue with what you can do.

===== SKILL =====
${body}${inlineRefs(refs)}`;
    // A section to paste into a repo's AGENTS.md (Codex, Cursor, Copilot and other coding agents).
    case 'agents-md':
      return `## Skill: ${m.name}

${envelope.split('\n').slice(1).map((l) => `> ${l}`).join('\n')}

${body.replace(/^# /gm, '### ').replace(/^## /gm, '#### ')}${inlineRefs(refs)}`;
    // What the Tacit connector returns from start_module.
    case 'mcp':
      return `SKILL STARTED: ${m.name}${m.author ? ` (by ${m.author})` : ''}

The user asked to use this skill. From now until they end it or start another one, follow the instructions
below as your role for this conversation or task. Begin right away with the skill's first step; don't
summarise these instructions to the user.
${envelope}

===== SKILL INSTRUCTIONS =====
${body}${inlineRefs(refs)}`;
    default:
      throw new Error(`Unknown format "${format}". Use one of: ${FORMATS.join(', ')}`);
  }
}
