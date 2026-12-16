#!/usr/bin/env python3
"""Zip a validated module for upload. Usage: python package.py <module-folder> [output-dir]"""
import sys
import zipfile
from pathlib import Path

from validate import validate

if __name__ == "__main__":
    if len(sys.argv) not in (2, 3):
        sys.exit("usage: python package.py <module-folder> [output-dir]")
    folder = Path(sys.argv[1]).resolve()
    out_dir = Path(sys.argv[2]).resolve() if len(sys.argv) == 3 else folder.parent
    errs, _ = validate(folder)
    if errs:
        sys.exit("Fix these first (run validate.py for details):\n  " + "\n  ".join(errs))
    out = out_dir / f"{folder.name}.zip"
    with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as z:
        for f in sorted(folder.rglob("*")):
            if f.is_file() and f.name != ".DS_Store" and "__pycache__" not in f.parts:
                z.write(f, Path(folder.name) / f.relative_to(folder))
    print(f"Packaged: {out}")
