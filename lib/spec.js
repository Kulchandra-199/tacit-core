// Tacit skill spec: one manifest for every skill (ours or community), computed from the standard SKILL.md.
// It records what the skill needs, what it promises, and how agent-ready it is, so every skill can be
// delivered to any AI or agent in the same predictable shape (see adapters.js).
import { createHash } from 'node:crypto';
import { parseFrontmatter } from './validate.js';

export const SPEC = 'tacit/1';

const has = (re, text) => re.test(text);
const heading = (text, re) => text.split('\n').some((l) => /^#{1,4}\s/.test(l) && re.test(l));

// Phrases users actually type, taken from quotes in the description ("review my cold email", ...).
export function triggers(description) {
  // Double quotes only: single quotes clash with apostrophes ("what's the catch").
  return [...description.matchAll(/["“]([^"”]{3,60})["”]/g)].map((m) => m[1].trim()).slice(0, 8);
}

/**
 * @param {string} skillMd  full SKILL.md text
 * @param {object} opts
 * @param {string[]} opts.files   paths of other files in the skill folder, relative to it (e.g. "references/x.md")
 * @param {object} opts.meta      extra fields: author, license, source, kind...
 */
export function analyze(skillMd, { files = [], meta = {} } = {}) {
  const parsed = parseFrontmatter(skillMd);
  const fm = parsed?.fm ?? {};
  const body = parsed?.body ?? skillMd;
  const description = fm.description ?? '';
  const lower = body.toLowerCase();

  const scripts = files.filter((f) => /\.(py|sh|js|ts|mjs|rb)$/.test(f));
  const requires = {
    code_execution: scripts.length > 0 || has(/\b(run|execute)\b[^\n]{0,40}\b(script|python|bash|command)\b|```(bash|sh|python)\n/i, body),
    web: has(/\b(web search|search the web|fetch (the )?(url|page)|browse|http request)\b/i, body),
    files: has(/\b(upload(ed)?|attach(ed)?|\.docx|\.xlsx|\.pdf|\.csv|spreadsheet file)\b/i, body),
    tools: [...new Set([...body.matchAll(/`([a-z][a-z0-9_]{2,40})`\s+tool/gi)].map((m) => m[1]))],
  };

  const referenced = [...body.matchAll(/`((?:references|scripts|templates|assets)\/[^`\s]+)`/g)].map((m) => m[1]);
  const missing = referenced.filter((r) => !files.includes(r));

  const checks = [
    { id: 'identity', weight: 15, ok: !!fm.name && !!description, note: 'Frontmatter has a name and a description' },
    { id: 'triggers', weight: 15, ok: /\buse (it |this )?when\b/i.test(description) || triggers(description).length > 0 || heading(body, /when to use|use (it |this )?when/i) || /^\*\*use when\b|\bwhen to use (this skill)?:/im.test(body), note: 'Says when to use it (description or a "When to use" section)' },
    { id: 'inputs', weight: 15, ok: heading(body, /before you start|inputs?|requirements|what you need|setup|prerequisites/i) || has(/\bask (the user )?for\b/i, body), note: 'States what it needs before starting' },
    { id: 'output', weight: 20, ok: heading(body, /output|scorecard|deliverable|format|report|template|response/i) || /```[\s\S]{40,}?```/.test(body), note: 'Defines the shape of its output' },
    { id: 'stop', weight: 15, ok: has(/when to stop|escalat|hand ?off|human review|get a human|do not proceed|never\b|refuse|out of scope/i, body), note: 'Says when to stop or hand off to a human' },
    { id: 'self_contained', weight: 10, ok: missing.length === 0, note: missing.length ? `Missing files: ${missing.join(', ')}` : 'All referenced files are included' },
    { id: 'portable', weight: 10, ok: !has(/\/Users\/|C:\\\\|claude\.ai\/settings|click the (button|icon)/i, body), note: 'No machine-specific paths or app-only UI steps' },
  ];
  const score = checks.reduce((s, c) => s + (c.ok ? c.weight : 0), 0);
  // A "thin" skill is a generic template: a stock persona plus a placeholder output and boilerplate tips.
  // A contract can make it predictable but can't add expertise, so it's flagged separately.
  const thin = /\[your formatted output here\]|\[actionable next steps\]/i.test(body)
    || (/^you are an expert\b/im.test(body) && body.split('\n').filter((l) => l.trim()).length < 45);

  return {
    spec: SPEC,
    name: fm.name ?? '',
    description,
    version: createHash('sha256').update(skillMd).digest('hex').slice(0, 12),
    kind: meta.kind ?? (heading(body, /scorecard|session|drill|examiner/i) ? 'practice' : scripts.length ? 'tooling' : 'work'),
    triggers: triggers(description),
    requires,
    surfaces: { chat: !requires.code_execution, agent: true },
    size: { lines: skillMd.split('\n').length, files: files.length },
    readiness: { score, level: score >= 85 ? 'agent-ready' : score >= 60 ? 'usable' : 'needs-work', checks },
    thin,
    author: meta.author ?? null,
    license: meta.license ?? fm.license ?? null,
    source: meta.source ?? null,
  };
}
