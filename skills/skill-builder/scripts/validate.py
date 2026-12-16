#!/usr/bin/env python3
"""Check a module folder before packaging. Usage: python validate.py <module-folder>"""
import re
import sys
from pathlib import Path


def validate(folder: Path):
    errors, warnings = [], []
    skill = folder / "SKILL.md"
    if not skill.is_file():
        return [f"{folder}: no SKILL.md"], warnings
    text = skill.read_text(encoding="utf-8")

    m = re.match(r"^---\n(.*?)\n---\n", text, re.S)
    if not m:
        return ["SKILL.md must start with a --- frontmatter --- block"], warnings
    fm = {}
    for line in m.group(1).splitlines():
        if ":" in line:
            k, v = line.split(":", 1)
            fm[k.strip()] = v.strip()

    name = fm.get("name", "")
    if name != folder.name:
        errors.append(f'frontmatter name "{name}" must equal folder name "{folder.name}"')
    if not re.fullmatch(r"[a-z0-9-]{1,64}", name):
        errors.append("name must be lowercase letters, digits and hyphens, max 64 chars")
    desc = fm.get("description", "")
    if not desc or len(desc) > 1024:
        errors.append("description is required and must be at most 1024 characters")

    for f in (p for p in folder.rglob("*.md") if "templates" not in p.relative_to(folder).parts):
        body = f.read_text(encoding="utf-8")
        if re.search(r"\{\{\w+\}\}", body) or re.search(r"<(module-name|skill-name|expert name|brand|question|Stage name|Step|Dimension \d)[^>]*>", body):
            errors.append(f"{f.relative_to(folder)}: template placeholder left in")

    if len(text.splitlines()) > 500:
        errors.append("SKILL.md is over 500 lines; move detail into references/")
    elif len(text.splitlines()) > 150:
        warnings.append("SKILL.md is over 150 lines; consider moving detail into references/")
    if "scorecard" not in text.lower() and "## output" not in text.lower():
        warnings.append("no Scorecard (practice) or Output (work) section found")
    for ref in re.findall(r"`(references/[^`]+)`", text):
        if not (folder / ref).is_file():
            errors.append(f"SKILL.md mentions {ref} but that file does not exist")
    return errors, warnings


if __name__ == "__main__":
    if len(sys.argv) != 2:
        sys.exit("usage: python validate.py <module-folder>")
    errs, warns = validate(Path(sys.argv[1]).resolve())
    for w in warns:
        print("warning:", w)
    for e in errs:
        print("error:", e)
    if errs:
        sys.exit(1)
    print("OK: module is valid")
