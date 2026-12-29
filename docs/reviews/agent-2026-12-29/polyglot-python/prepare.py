"""Extract just the pinned, hash-checked Python practice files."""

import hashlib
import json
import sys
import zipfile

from grade import BASE, TASKS

SHA = "7e0611e77b54e2dea774cdc0aa00cf9f7ed6144f"
files = json.loads((BASE / "tasks.sha256.json").read_text())
assert len(files) == 280
with zipfile.ZipFile(sys.argv[1]) as z:
    if z.comment and z.comment.decode() != SHA:
        raise ValueError("Unexpected benchmark revision")
    root = z.namelist()[0].split("/")[0] + "/python/exercises/practice/"
    for name, digest in files.items():
        data = z.read(root + name)
        if hashlib.sha256(data).hexdigest() != digest:
            raise ValueError(name)
        path = TASKS / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(data)
assert len(list(TASKS.iterdir())) == 34
print("Verified 280 Python track files at", SHA)
