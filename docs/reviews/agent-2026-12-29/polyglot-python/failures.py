"""Export only the failing test names and feedback lengths, never the error bodies."""

import json
import re
from pathlib import Path

BASE = Path(__file__).resolve().parent


def failed_attempts(path):
    rec = json.loads(path.read_text())
    output = []
    for i, attempt in enumerate(rec["attempts"], 1):
        if attempt["tests"]["ok"]:
            continue
        feedback = (path.parent / f"feedback{i}.txt").read_text()
        cases = re.findall(r"^(?:ERROR|FAILED) ([a-zA-Z0-9_]+\.py(?:::\w+)*)", feedback, re.MULTILINE)
        output.append(
            {
                "attempt": i,
                "failure_ids": cases,
                "characters": len(feedback),
                "sent_back": min(len(feedback), 14000) if i < len(rec["attempts"]) else 0,
                "cli_rc": attempt["rc"],
            }
        )
    return output


if __name__ == "__main__":
    report = {}
    for agent, folder in [("laji", "laji"), ("pi", "pi-results")]:
        results = sorted((BASE / folder).glob("*/result.json"))
        assert len(results) == 34
        report[agent] = {p.parent.name: items for p in results if (items := failed_attempts(p))}
    (BASE / "failures.json").write_text(json.dumps(report, indent=2) + "\n")
