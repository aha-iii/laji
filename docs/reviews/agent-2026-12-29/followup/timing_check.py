"""Interleaved local CLI checks. Count child lifetime only, including HTTP calls."""
import hashlib
import json
import statistics
import sys
import tempfile
from pathlib import Path

from continuation_check import invoke, ORIGINAL, READ, SUCCESS, UPDATED


def trial(binary):
    times = []
    with tempfile.TemporaryDirectory() as tmp:
        workspace = Path(tmp) / "project"
        workspace.mkdir()
        file = workspace / "example.py"
        file.write_text(ORIGINAL)
        seen = invoke(binary, workspace, [READ, SUCCESS], ["--file", file.name], times)
        assert ORIGINAL.strip() in seen[0] and file.read_text() == UPDATED
        seen = invoke(binary, workspace, [READ], ["--continue-last"], times)
        assert all(line in seen[0] for line in UPDATED.splitlines()), seen[0][:350]
    return times


if __name__ == "__main__":
    assert __debug__ and len(sys.argv) == 5
    versions = ["old_release", "old_debug", "online_debug", "final_debug"]
    bins = [Path(name).resolve(strict=True) for name in sys.argv[1:]]
    samples = {label: [] for label in versions}
    for binary in bins:
        trial(binary)
    for i in range(20):
        for k in range(len(bins)):
            index = (i+k) % len(bins)
            samples[versions[index]].append(trial(bins[index]))
    report = {}
    for key, binary in zip(versions, bins):
        pairs = samples[key]
        report[key] = dict(sha256=hashlib.sha256(binary.read_bytes()).hexdigest(),
                           median_ms=[round(statistics.median(xs), 3) for xs in zip(*pairs)],
                           samples_ms=pairs)
    print(json.dumps(report, indent=2))
