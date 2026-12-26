"""Run on macOS or Linux from the repository root after cargo build --release."""
import argparse
import hashlib
import json
import math
import os
import platform
import random
import subprocess
import sys
import tempfile
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
NATIVE = ROOT / "tools/reviews-ratings/target/release/reviews-ratings"


def fixture(directory, count, case):
    rows = [
        dict(scope="store" if not i else "group" if i % 5 == 0 else "product",
             id=f"gid://shopify/Product/{12000000+i}" if i else "site",
             stars=[i % 5, i % 3, i % 11, i % 13, i % 17])
        for i in range(count)
    ]
    random.Random(59).shuffle(rows)
    candidate, changes = [], []
    for i, row in enumerate(reversed(rows)):
        if case == "dense" or (case != "match" and i % 17 == 1):
            stars = row["stars"].copy()
            stars[3] += 1
            candidate.append(dict(row, stars=stars))
            changes.append(dict(subject=row["scope"] + "/" + row["id"],
                                reason="rating_delta", byStar=[0, 0, 0, 1, 0]))
        else:
            candidate.append(row)
    expected = dict(matched=not changes, subjects=count,
                    differences=sorted(changes, key=lambda r: r["subject"]))

    def write(name, records):
        path = directory / name
        path.write_text(json.dumps(records, separators=(",", ":")), encoding="utf8")
        return str(path)

    if case == "inventory":
        catalog = [dict(scope=r["scope"], id=r["id"]) for r in rows]
        args = [write("source", rows), write("candidate", candidate[:10000]),
                "--inventory", write("catalog", catalog)]
        for i in range(10000, count, 10000):
            args.extend(["--candidate-part", write(str(i), candidate[i:i+10000])])
        expected["inventory"] = dict(subjects=count, missingFromBoth=[], unexpected=[])
    else:
        args = [write("source", rows), write("candidate", candidate)]
    return args, int(bool(changes)), (json.dumps(expected, indent=2) + "\n").encode()


def measure(command, args, exit_code, expected):
    with tempfile.TemporaryFile() as output:
        start = time.perf_counter_ns()
        with subprocess.Popen(command + args, stdout=output) as child:
            _, status, usage = os.wait4(child.pid, 0)
            child.returncode = os.waitstatus_to_exitcode(status)
        elapsed = (time.perf_counter_ns() - start) / 1e6
        output.seek(0)
        if child.returncode != exit_code or output.read() != expected:
            raise RuntimeError(f"Incorrect report or exit code from {command[0]}")
        return [round(elapsed, 3), round((usage.ru_utime + usage.ru_stime) * 1000, 3),
                round(usage.ru_maxrss / 1024 if sys.platform == "darwin" else usage.ru_maxrss)]


def stats(values):
    ordered = sorted(values)
    return [ordered[0], ordered[-1]] + [
        ordered[math.ceil(len(ordered) * p / 100) - 1] if len(values) * (100-p) >= 100 else None
        for p in (50, 95, 99)
    ]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--pairs", type=int, default=21)
    options = parser.parse_args()
    if not 5 <= options.pairs <= 250:
        parser.error("--pairs must be in [5, 250]")
    engines = {"node": ["node", str(ROOT / "scripts/reconcile-ratings.ts")],
               "rust": [str(NATIVE)]}
    print(json.dumps(dict(host=platform.platform(), cores=os.cpu_count(), load=os.getloadavg(),
                          node=subprocess.check_output(["node", "-v"], text=True).strip(),
                          binarySha256=hashlib.sha256(NATIVE.read_bytes()).hexdigest(),
                          columns=["elapsedMs", "cpuMs", "peakKiB"],
                          summary=["min", "max", "p50", "p95", "p99"],
                          warmups=2, pairs=options.pairs)), flush=True)
    for count, case in [(7,"match"), (10000,"sparse"), (10000,"dense"),
                        (100001,"match"), (100001,"sparse"), (100001,"inventory")]:
        with tempfile.TemporaryDirectory() as directory:
            args, code, expected = fixture(Path(directory), count, case)
            samples = {name: [] for name in engines}
            for i in range(-2, options.pairs):
                for name in (engines if i % 2 == 0 else reversed(engines)):
                    trial = measure(engines[name], args, code, expected)
                    if i >= 0:
                        samples[name].append(trial)
            print(json.dumps(dict(subjects=count, case=case, expectedExit=code,
                                  inputBytes=sum(p.stat().st_size for p in Path(directory).iterdir()),
                                  outputBytes=len(expected), matchedRuns=2*(options.pairs+2),
                                  rustFaster=sum(b[0]<a[0] for a,b in zip(samples["node"],samples["rust"])),
                                  summary={k:list(map(stats,zip(*v))) for k,v in samples.items()},
                                  samples=samples, load=os.getloadavg())), flush=True)


if __name__ == "__main__":
    main()
