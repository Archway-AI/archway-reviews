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


def snapshots(count, case):
    rows = [
        dict(scope="store" if not i else "group" if i % 5 == 0 else "product",
             id=f"gid://shopify/Product/{12000000+i}" if i else "site",
             stars=[i % 5, i % 3, i % 11, i % 13, i % 17])
        for i in range(count)
    ]
    random.Random(59).shuffle(rows)
    candidate, changes = [], []
    for i, row in enumerate(reversed(rows)):
        if case == "one-sided" and i % 17 == 0:
            key = row["scope"] + "/" + row["id"]
            candidate.append(dict(row, id=row["id"] + "-new"))
            changes.append(dict(subject=key, reason="missing_in_candidate", byStar=None))
            changes.append(dict(subject=key + "-new", reason="only_in_candidate", byStar=None))
        elif case in ("dense", "approved-dense") or (case not in ("match", "approved-match") and i % 17 == 1):
            stars = row["stars"].copy()
            stars[3] += 1
            candidate.append(dict(row, stars=stars))
            changes.append(dict(subject=row["scope"] + "/" + row["id"],
                                reason="rating_delta", byStar=[0, 0, 0, 1, 0]))
        else:
            candidate.append(row)
    return rows, candidate, changes


def long_id_snapshots(count):
    # Exercise the maximum number of files and the longest permitted IDs.
    rows = [
        dict(scope="store" if not i else "group" if i % 5 == 0 else "product",
             id="subject/" + str(i).zfill(120) if i else "site",
             stars=[i % 17, i % 11, i % 3, i % 7, i % 13])
        for i in range(count)
    ]
    candidate = list(reversed(rows))
    changes = []
    for i in range(0, count, 9973):
        row = rows[i]
        stars = row["stars"].copy()
        stars[4] += 1
        candidate[count - 1 - i] = dict(row, stars=stars)
        changes.append(dict(subject=row["scope"] + "/" + row["id"],
                            reason="rating_delta", byStar=[0, 0, 0, 0, 1]))
    return rows, candidate, changes


def fixture(directory, count, case, *, host="shopify", vendor="yotpo", zero_products=0):
    full = case == "full-pages"
    paged = case in ("paged", "paged-missing") or full
    approved = case in ("approved", "approved-match", "approved-dense", "one-sided") or paged
    rows, candidate, changes = long_id_snapshots(count) if full else snapshots(count, case)
    if zero_products:
        assert case == "approved-match"
        # Matching candidates reuse the source rows in reverse order.
        selected = [row for row in rows if row["scope"] == "product"][:zero_products]
        assert len(selected) == zero_products
        for row in selected:
            row["stars"] = [0] * 5
    expected = dict(matched=not changes, subjects=count,
                    differences=sorted(changes, key=lambda r: r["subject"]))

    def write(name, records):
        path = directory / name
        path.write_text(json.dumps(records, separators=(",", ":")), encoding="utf8")
        return str(path)

    def split(name, records):
        return [write(name + str(i), records[i::64]) for i in range(64)]

    if case == "inventory" or approved:
        catalog = [dict(scope=r["scope"], id=r["id"]) for r in rows]
        missing, unexpected = [], []
        if case == "one-sided":
            # A replacement adds a new observed subject outside the original catalog.
            unexpected = [d["subject"] for d in changes if d["reason"] == "only_in_candidate"]
            expected["subjects"] += len(unexpected)
        if case == "paged-missing":
            for item in catalog:
                unexpected.append(item["scope"] + "/" + item["id"])
                item["id"] += "-absent"
                missing.append(item["scope"] + "/" + item["id"])
        if full:
            sources = split("source", rows)
            parts = split("candidate", candidate)
            pages = split("catalog", catalog[1:] + catalog[:1])
        else:
            sources = [write("source", rows)]
            parts = [write("candidate" + str(i), candidate[i:i+10000]) for i in range(0, count, 10000)]
            if paged:
                pages = [write("catalog" + str(i), catalog[i:i+10000]) for i in range(0, count, 10000)]
            else:
                pages = [write("catalog", catalog)]
        args = [sources[0], parts[0], "--inventory", pages[0]]
        for path in sources[1:]:
            args.extend(["--source-part", path])
        for path in parts[1:]:
            args.extend(["--candidate-part", path])
        for path in pages[1:]:
            args.extend(["--inventory-part", path])
        expected["inventory"] = dict(subjects=count, missingFromBoth=sorted(missing),
                                     unexpected=sorted(unexpected))
        expected["matched"] = expected["matched"] and not missing and not unexpected
        if approved:
            def sha(path):
                return hashlib.sha256(Path(path).read_bytes()).hexdigest()
            version = "v2" if paged else "v1"
            receipt = write("receipt", dict(schema="archway.reviews.rating-files." + version,
                vendor=vendor, account="reference", store="fixture.example", host=host,
                tenantId="019b65a7-a1d9-74a1-b33d-aa81f04e4200", lifecycleGeneration="4",
                cutoffUnixMs=1798300000000, inventory=list(map(sha, pages)) if paged else sha(pages[0]),
                source=list(map(sha, sources)), candidate=list(map(sha, parts))))
            expected["receiptSha256"] = sha(receipt)
            args[4:4] = ["--receipt", receipt, sha(receipt)]
    else:
        args = [write("source", rows), write("candidate", candidate)]
    assert approved == ("--receipt" in args and "receiptSha256" in expected)
    return args, int(not expected["matched"]), (json.dumps(expected, indent=2) + "\n").encode()


def summary_bytes(report):
    changes = report["differences"]
    inventory = report["inventory"]
    reasons = [row["reason"] for row in changes]
    deltas = [row["byStar"] for row in changes if row["byStar"] is not None]
    summary = dict(
        schema="archway.reviews.rating-summary.v1", receiptSha256=report["receiptSha256"],
        matched=report["matched"], subjects=report["subjects"],
        inventorySubjects=inventory["subjects"], missingFromBoth=len(inventory["missingFromBoth"]),
        unexpected=len(inventory["unexpected"]), missingInCandidate=reasons.count("missing_in_candidate"),
        onlyInCandidate=reasons.count("only_in_candidate"), ratingDelta=reasons.count("rating_delta"),
        changedSubjectsByStar=[sum(delta[i] != 0 for delta in deltas) for i in range(5)]
    )
    return (json.dumps(summary, indent=2) + "\n").encode()


def triage_bytes(report, summary):
    # Project the independently generated, sorted full answer, never child output.
    inventory = report["inventory"]
    examples = dict(missingFromBoth=inventory["missingFromBoth"][:8],
                    unexpected=inventory["unexpected"][:8],
                    missingInCandidate=[], onlyInCandidate=[], ratingDelta=[])
    buckets = {"missing_in_candidate": "missingInCandidate",
               "only_in_candidate": "onlyInCandidate", "rating_delta": "ratingDelta"}
    for change in report["differences"]:
        sample = examples[buckets[change["reason"]]]
        if len(sample) < 8:
            sample.append(change["subject"])
    triage = dict(schema="archway.reviews.rating-triage.v1", summary=json.loads(summary),
                  examples=examples)
    return (json.dumps(triage, indent=2) + "\n").encode()


def explanation_case(args, full_report, key=None):
    # Independent answer from the generated files. Use a group with a changed
    # bucket when available. Cover equal groups and unexpected groups as well.
    report = json.loads(full_report)
    key = key or next((d["subject"] for d in report["differences"] if d["subject"].startswith("group/")),
               "group/gid://shopify/Product/12000005")
    scope, subject_id = key.split("/", 1)

    def find(first, flag):
        paths = [args[first]] + [args[i+1] for i, a in enumerate(args) if a == flag]
        for page, path in enumerate(paths, 1):
            for index, row in enumerate(json.loads(Path(path).read_bytes()), 1):
                if (row["scope"], row["id"]) == (scope, subject_id):
                    hit = dict(page=page, row=index)
                    if "stars" in row:
                        stars = row["stars"]
                        hit.update(stars=stars, reviews=str(sum(stars)),
                                   weightedSum=str(sum(i*n for i, n in enumerate(stars, 1))))
                    return hit
        return None

    source = find(0, "--source-part")
    candidate = find(1, "--candidate-part")
    inventory = find(3, "--inventory-part")
    delta = [b-a for a, b in zip(source["stars"], candidate["stars"])]
    explanation = dict(schema="archway.reviews.rating-explanation.v1",
                       receiptSha256=report["receiptSha256"], matched=report["matched"],
                       subject=key, inventory=inventory, source=source, candidate=candidate,
                       reason="rating_delta" if any(delta) else "equal", byStar=delta)
    output = (json.dumps(explanation, indent=2) + "\n").encode()
    if len(output) >= 2048:
        raise ValueError("Expected a single compact subject")
    return ["--explain", key], output


def measure(command, args, exit_code, expected):
    with tempfile.TemporaryFile() as output:
        start = time.perf_counter_ns()
        # An intentionally incomplete manifest emits usage once per trial.
        stderr = subprocess.DEVNULL if exit_code == 2 else None
        with subprocess.Popen(command + args, stdout=output, stderr=stderr) as child:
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


def benchmark_batches(pairs, single):
    # Check exact JSON and receipt scope before comparing costs. Sequential jobs
    # add elapsed and CPU time but never consume both processes' RSS at once.
    for count, case, size in [(7, "approved", 2), (10000, "approved-match", 8),
                              (100001, "approved-dense", 8), (100001, "full-pages", 8)]:
        with tempfile.TemporaryDirectory() as directory:
            args, code, full = fixture(Path(directory), count, case)
            pos = args.index("--receipt") + 3
            keys = ["store/site"]
            for n in range(1, size):
                subject_id = ("subject/" + str(n).zfill(120) if case == "full-pages"
                              else f"gid://shopify/Product/{12000000+n}")
                keys.append(("group/" if n % 5 == 0 else "product/") + subject_id)
            singles = [explanation_case(args, full, key) for key in keys]
            combined = (json.dumps([json.loads(data) for _, data in singles], indent=2) + "\n").encode()
            modes = {
                "single": (single, singles),
                "batch": ([str(NATIVE)], [(["--explain-batch", ",".join(keys)], combined)]),
            }
            samples = {name: [] for name in modes}
            for i in range(-2, pairs):
                for mode in (modes if i % 2 == 0 else reversed(modes)):
                    command, attempts = modes[mode]
                    trials = [measure(command, args[:pos] + flags + args[pos:], code, expected)
                              for flags, expected in attempts]
                    if i >= 0:
                        elapsed, cpu, peak = zip(*trials)
                        samples[mode].append([round(sum(elapsed), 3), round(sum(cpu), 3), max(peak)])
            wins = sum(b[0] < a[0] for a, b in zip(samples["single"], samples["batch"]))
            print(json.dumps(dict(subjects=count, case=case, requested=size, expectedExit=code,
                                  matchedRuns=(size+1)*(pairs+2), batchFaster=wins,
                                  summary={k: list(map(stats, zip(*v))) for k, v in samples.items()},
                                  samples=samples, load=os.getloadavg())), flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--pairs", type=int, default=21)
    parser.add_argument("--count", type=int, help="Subjects per triage input (default 100001)")
    parser.add_argument("--baseline-native", type=Path, help="Compare a trusted prior release binary instead of Node")
    parser.add_argument("--baseline-node", type=Path, help="Compare a trusted prior Node entry point with Node for --part-counts")
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--paged", action="store_true", help="Include paged catalogs up to 300,000 subjects")
    mode.add_argument("--receipts", action="store_true", help="Time independently pinned exports at three sizes")
    mode.add_argument("--full-pages", action="store_true",
                      help="Compare 64 files per input and 128-byte product IDs for each receipt scope")
    mode.add_argument("--summaries", action="store_true",
                      help="Compare complete native reports with native count-only reports")
    mode.add_argument("--triage", action="store_true",
                      help="Compare native full, summary and bounded private triage reports")
    mode.add_argument("--explanation-batches", action="store_true",
                      help="Compare repeated single-subject commands with one bounded batch")
    mode.add_argument("--explanations", action="store_true",
                      help="Compare full native reports with one approved group explanation")
    mode.add_argument("--large-reports", action="store_true",
                      help="Compare full reports for 300,000 subjects, including a disjoint inventory")
    mode.add_argument("--part-counts", action="store_true",
                      help="Compare a complete paged receipt and omitted candidate or inventory pages")
    options = parser.parse_args()
    if not 5 <= options.pairs <= 250:
        parser.error("--pairs must be in [5, 250]")
    if options.count is not None and (not options.triage or not 7 <= options.count <= 300000):
        parser.error("--count requires --triage and must be in [7, 300000]")
    if options.baseline_node and (not options.part_counts or options.baseline_native):
        parser.error("--baseline-node requires --part-counts without --baseline-native")
    engines = {"node": ["node", str(ROOT / "scripts/reconcile-ratings.ts")],
               "rust": [str(NATIVE)]}
    reference = "node"
    previous = None
    compact = "explanation" if options.explanations else "summary" if options.summaries else None
    columns = ["elapsedMs", "cpuMs", "peakKiB"]
    if compact or options.triage:
        if options.baseline_native:
            parser.error("Compact reports use a single release binary")
        reference = "full"
        if options.triage:
            engines = {name: [str(NATIVE)] for name in ("full", "summary", "triage")}
            columns.append("outputBytes")
        else:
            engines = {reference: [str(NATIVE)], compact: [str(NATIVE)]}
    if options.baseline_native:
        reference = "baseline"
        previous = hashlib.sha256(options.baseline_native.read_bytes()).hexdigest()
        engines = {reference: [str(options.baseline_native.resolve())], "rust": [str(NATIVE)]}
    if options.baseline_node:
        reference = "baseline"
        previous = hashlib.sha256(options.baseline_node.read_bytes()).hexdigest()
        engines = {reference: ["node", str(options.baseline_node.resolve())], "node": engines["node"]}
    print(json.dumps(dict(previousSha256=previous,host=platform.platform(), cores=os.cpu_count(), load=os.getloadavg(),
                          node=subprocess.check_output(["node", "-v"], text=True).strip(),
                          binarySha256=hashlib.sha256(NATIVE.read_bytes()).hexdigest() if not options.baseline_node else None,
                          nodeScriptSha256=hashlib.sha256((ROOT / "scripts/reconcile-ratings.ts").read_bytes()).hexdigest(),
                          columns=columns,
                          summary=["min", "max", "p50", "p95", "p99"],
                          warmups=2, pairs=options.pairs)), flush=True)
    if options.explanation_batches:
        return benchmark_batches(options.pairs, engines["baseline"] if previous else engines["rust"])
    cases = [(7,"match"), (10000,"sparse"), (10000,"dense"),
             (100001,"match"), (100001,"sparse"), (100001,"inventory")]
    if options.receipts:
        cases = [(size, "approved") for size in (7, 10000, 100001)]
        cases.extend([(10000, "approved-dense"), (100001, "approved-match")])
    if options.paged:
        cases = [(100001, "paged"), (100001, "paged-missing"), (300000, "paged")]
    if options.part_counts:
        cases = [(100001, case) for case in ("paged", "short-candidate", "short-inventory")]
    if options.large_reports:
        cases = [(300000, case) for case in ("approved-dense", "paged-missing", "paged", "approved-match")]
    if compact:
        cases = [(size, "approved-dense") for size in (7, 10000, 100001, 300000)]
        cases.extend([(100001, case) for case in ("approved-match", "approved", "paged-missing")])
    if options.triage:
        count = options.count or 100001
        cases = [(count, case) for case in ("approved-match", "approved", "approved-dense",
                                            "paged-missing", "one-sided")]
        if count >= 64:
            cases.append((count, "full-pages"))
    runs = [(count, case, {}) for count, case in cases]
    if options.full_pages:
        runs = [(100001, "full-pages", dict(host=host, vendor=vendor))
                for host in ("shopify", "commerce") for vendor in ("yotpo", "judgeme", "okendo")]
    for count, case, scope in runs:
        with tempfile.TemporaryDirectory() as directory:
            args, code, expected = fixture(Path(directory), count, "paged" if options.part_counts else case, **scope)
            if options.part_counts and case != "paged":
                # Keep the approved receipt and all files intact. Omit just one CLI argument pair.
                flag = "--candidate-part" if case == "short-candidate" else "--inventory-part"
                pos = args.index(flag)
                del args[pos:pos + 2]
                code, expected = 2, b""
            inputs = {name: (args, expected) for name in engines}
            if compact or options.triage:
                pos = args.index("--receipt") + 3
                if options.explanations:
                    flags, report = explanation_case(args, expected)
                    inputs["explanation"] = (args[:pos] + flags + args[pos:], report)
                else:
                    report = json.loads(expected)
                    summary = summary_bytes(report)
                    inputs["summary"] = (args[:pos] + ["--summary"] + args[pos:], summary)
                    if options.triage:
                        inputs["triage"] = (args[:pos] + ["--triage"] + args[pos:],
                                            triage_bytes(report, summary))
                    del report
            samples = {name: [] for name in engines}
            order = list(engines)
            for i in range(-2, options.pairs):
                start = i % len(order)
                for name in order[start:] + order[:start]:
                    flags, output = inputs[name]
                    trial = measure(engines[name], flags, code, output)
                    if i >= 0:
                        if options.triage:
                            trial.append(len(output))
                        samples[name].append(trial)
            target = "triage" if options.triage else compact or "rust"
            if options.baseline_node:
                target = "node"
            wins = sum(b[0] < a[0] for a, b in zip(samples[reference], samples[target]))
            comparison = {target + "Faster": wins}
            if compact:
                comparison[compact + "Bytes"] = len(inputs[compact][1])
            if options.triage:
                comparison["inputSubjects"] = count
                comparison["observedSubjects"] = json.loads(inputs["summary"][1])["subjects"]
                comparison["triageFasterThanSummary"] = sum(
                    b[0] < a[0] for a, b in zip(samples["summary"], samples["triage"]))
                comparison["summaryBytes"] = len(inputs["summary"][1])
                comparison["triageBytes"] = len(inputs["triage"][1])
            subjects = comparison.get("observedSubjects", count)
            print(json.dumps(dict(subjects=subjects, case=case, expectedExit=code,
                                  inputBytes=sum(p.stat().st_size for p in Path(directory).iterdir() if str(p) in args),
                                  outputBytes=len(expected), matchedRuns=len(engines)*(options.pairs+2),
                                  **comparison,
                                  summary={k:list(map(stats,zip(*v))) for k,v in samples.items()},
                                  samples=samples, load=os.getloadavg(), **scope)), flush=True)


if __name__ == "__main__":
    main()
