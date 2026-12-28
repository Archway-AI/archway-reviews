"""Time synthetic, pinned Okendo receipts on macOS or Linux after cargo build --release."""
import argparse
import hashlib
import itertools
import json
import os
import platform
import random
import subprocess
import tempfile
from pathlib import Path

from benchmark import NATIVE, measure, stats, summary_bytes
from benchmark_control import encode, write

CASES = ("no-pairs", "sparse", "dense", "inventory-only", "equal-zero", "mixed", "mismatch")
HOSTS = ("shopify", "commerce")

# Only for these single-page v1 fixtures. The native summary already validated the
# files. Verify the pins again because the projection opens them a second time.
PROJECT = r"""
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
const [raw, receiptPath, source, candidate, inventory] = process.argv.slice(1);
const summary = JSON.parse(raw);
function read(path, pin) {
  const bytes = readFileSync(path);
  if (createHash("sha256").update(bytes).digest("hex") !== pin) process.exit(2);
  return JSON.parse(bytes);
}
const receipt = read(receiptPath, summary.receiptSha256);
const flags = new Map();
function scan(path, pin, bit) {
  for (const { scope, id } of read(path, pin)) {
    if (scope === "product") flags.set(id, (flags.get(id) ?? 0) | bit);
  }
}
scan(source, receipt.source[0], 1);
scan(candidate, receipt.candidate[0], 2);
scan(inventory, receipt.inventory, 4);
let pairs = 0;
const first = [];
for (const id of flags.keys()) {
  if (!/^[0-9]{1,20}$/.test(id) || !flags.has("shopify-" + id)) continue;
  pairs++;
  if (first.length === 8 && id >= first[7]) continue;
  const at = first.findIndex(old => id < old);
  first.splice(at < 0 ? first.length : at, 0, id);
  if (first.length > 8) first.pop();
}
function side(id) {
  const mask = flags.get(id);
  return { subject: "product/" + id, source: Boolean(mask & 1),
           candidate: Boolean(mask & 2), inventory: Boolean(mask & 4) };
}
const examples = first.map(id => ({ plain: side(id), prefixed: side("shopify-" + id) }));
const matched = summary.matched && pairs === 0;
console.log(JSON.stringify({ schema: "archway.reviews.rating-okendo-aliases.v1",
                             matched, summary, pairs, examples }, null, 2));
process.exitCode = matched ? 0 : 1;
"""


def snapshots(count, case):
    # Count the union, including subjects present only in inventory.
    pairs = min(9, count // 2)
    if case in ("no-pairs", "mismatch"):
        pairs = 0
    elif case == "sparse":
        pairs = max(1, count // 10000)
    elif case == "dense":
        pairs = count // 2
    elif case == "inventory-only":
        # Probe the sorted catalog at scale while keeping both snapshots nonempty.
        pairs = (count - 1) // 2
    source, candidate, inventory = {}, {}, set()
    digits = ("2", "00", "1", "10", "02", "0", "00000000000000000003", "011", "9")
    mixed = (("s", "c"), ("i", "sc"), ("si", "ci"), ("sci", "i"))
    for i in range(pairs):
        key = digits[i] if i < len(digits) else str(i + 100)
        sides = ("sci", "sci")
        if case == "inventory-only":
            sides = ("i", "i")
        elif case == "mixed":
            sides = mixed[i % len(mixed)]
        for prefix, present in zip(("", "shopify-"), sides):
            subject = "product/" + prefix + key
            stars = [0] * 5 if case == "equal-zero" else [i % 7, 1, 2, 3, 4]
            if "s" in present:
                source[subject] = stars
            if "c" in present:
                candidate[subject] = stars
            if "i" in present:
                inventory.add(subject)
    # Controls for numeric coercion, the 20-digit limit and cross-scope leakage.
    controls = ("product/71", "product/shopify-071", "product/" + "7" * 21,
                "product/shopify-" + "7" * 21, "group/72", "product/shopify-72", "store/72")
    for i in range(count - 2 * pairs):
        prefix = "product/shopify-" if i % 2 else "product/"
        key = controls[i] if not pairs and i < len(controls) else prefix + str(10000000 + i)
        source[key] = candidate[key] = [i % 7, i % 13, 0, 1, 2]
        inventory.add(key)
    if case == "mismatch":
        candidate[controls[0]] = [0, 0, 0, 1, 3]
    return source, candidate, inventory, pairs


def oracle(source, candidate, inventory, pin):
    observed = source.keys() | candidate.keys()
    missing, extra = inventory - observed, observed - inventory
    changes = [dict(reason="missing_in_candidate", byStar=None) for _ in source.keys() - candidate.keys()]
    changes.extend(dict(reason="only_in_candidate", byStar=None) for _ in candidate.keys() - source.keys())
    for key in source.keys() & candidate.keys():
        if source[key] != candidate[key]:
            delta = [b - a for a, b in zip(source[key], candidate[key])]
            changes.append(dict(reason="rating_delta", byStar=delta))
    ordinary = summary_bytes(dict(
        receiptSha256=pin, subjects=len(observed), matched=not (changes or missing or extra),
        inventory=dict(subjects=len(inventory), missingFromBoth=missing, unexpected=extra),
        differences=changes))
    summary = json.loads(ordinary)
    products = {k.split("/", 1)[1] for k in observed | inventory if k.startswith("product/")}
    prefixed = {k[8:] for k in products if k.startswith("shopify-")}
    aliases = sorted(k for k in products & prefixed if k.isascii() and k.isdigit() and len(k) <= 20)

    def side(subject):
        return dict(subject=subject, source=subject in source, candidate=subject in candidate,
                    inventory=subject in inventory)

    examples = [dict(plain=side("product/" + k), prefixed=side("product/shopify-" + k))
                for k in aliases[:8]]
    return dict(schema="archway.reviews.rating-okendo-aliases.v1",
                matched=summary["matched"] and not aliases, summary=summary,
                pairs=len(aliases), examples=examples)


def fixture(directory, count, case, host):
    source, candidate, inventory, pairs = snapshots(count, case)
    rng = random.Random(59)

    def stream(name, values):
        rows = []
        for key in sorted(values):
            scope, identifier = key.split("/", 1)
            row = dict(scope=scope, id=identifier)
            if name != "inventory":
                row["stars"] = values[key]
            rows.append(row)
        rng.shuffle(rows)
        return write(directory / name, rows)

    receipt = dict(schema="archway.reviews.rating-files.v1", vendor="okendo", host=host,
                   account="reference", store="fixture.example",
                   tenantId="019b65a7-a1d9-74a1-b33d-aa81f04e4200", lifecycleGeneration="4",
                   cutoffUnixMs=1798300000000, source=[stream("source", source)],
                   candidate=[stream("candidate", candidate)], inventory=stream("inventory", inventory))
    pin = write(directory / "receipt", receipt)
    report = oracle(source, candidate, inventory, pin)
    if (len(source.keys() | candidate.keys() | inventory) != count or report["pairs"] != pairs
            or report["matched"] != (case == "no-pairs")
            or report["summary"]["matched"] != (case not in ("inventory-only", "mixed", "mismatch"))):
        raise ValueError("Invalid synthetic workload")
    return report, dict(source=len(source), candidate=len(candidate), inventory=len(inventory))


def benchmark(directory, count, case, host, pairs, order):
    report, rows = fixture(directory, count, case, host)
    summary = encode(report["summary"])
    combined = encode(report)
    status = int(not report["matched"])
    ordinary_status = int(not report["summary"]["matched"])
    receipt, source, candidate, inventory = [str(directory / name)
                                             for name in ("receipt", "source", "candidate", "inventory")]
    args = [source, candidate, "--inventory", inventory, "--receipt", receipt,
            report["summary"]["receiptSha256"]]
    projection = [summary.decode(), receipt, source, candidate, inventory]
    native = [str(NATIVE)]
    node = ["node", "--input-type=module", "-e", PROJECT]
    # Invalid pins must fail closed, even when a valid report would already be on hold.
    measure(native, args[:-1] + ["0" * 64, "--okendo-aliases"], 2, b"")
    measure(node, [*projection[:-1], source], 2, b"")

    samples = {k: [] for k in ("summary", "projection", "separate", "integrated")}
    for i in range(-2, pairs):
        trial = {}
        for mode in (reversed(order) if i % 2 else order):
            if mode == "integrated":
                trial[mode] = measure(native, args + ["--okendo-aliases"], status, combined)
            else:
                # The separate pipeline's first leg doubles as the summary-only control.
                # measure() checked its exact bytes before we pass them to Node.
                a = trial["summary"] = measure(native, args + ["--summary"], ordinary_status, summary)
                b = trial["projection"] = measure(node, projection, status, combined)
                trial[mode] = [round(a[0] + b[0], 3), round(a[1] + b[1], 3), max(a[2], b[2])]
        if i >= 0:
            for name in samples:
                samples[name].append(trial[name])
    wins = sum(a[0] < b[0] for a, b in zip(samples["integrated"], samples["separate"]))
    overhead = [round(a[0] - b[0], 3) for a, b in zip(samples["integrated"], samples["summary"])]
    print(json.dumps(dict(
        host=host, case=case, subjects=count, rows=rows, pairs=pairs, aliasPairs=report["pairs"],
        examples=len(report["examples"]), expectedExit=status, summaryExit=ordinary_status,
        receiptSha256=report["summary"]["receiptSha256"], reportSha256=hashlib.sha256(combined).hexdigest(),
        inputBytes=sum(file.stat().st_size for file in directory.iterdir()),
        outputBytes=dict(summary=len(summary), integrated=len(combined), projection=len(combined),
                         separate=len(summary) + len(combined)),
        firstAlternates=order, integratedFaster=wins, pairedSummaryOverheadMs=stats(overhead),
        samples=samples, load=os.getloadavg(),
        stats={k: dict(zip(("wallMs", "cpuMs", "rssKiB"), map(stats, zip(*v))))
               for k, v in samples.items()})), flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--pairs", type=int, default=5, help="Measured pairs per case (101 for tails)")
    parser.add_argument("--count", type=int, help="Unique subjects, including inventory (default 7 and 100001)")
    parser.add_argument("--host", choices=("both", *HOSTS), default="both")
    parser.add_argument("--case", choices=("all", *CASES), default="all")
    options = parser.parse_args()
    if not 1 <= options.pairs <= 101:
        parser.error("--pairs must be in [1, 101]")
    if options.count is not None and not 7 <= options.count <= 100001:
        parser.error("--count must be in [7, 100001]")
    print(json.dumps(dict(
        vendor="okendo", synthetic=True, warmups=2, pairs=options.pairs, platform=platform.platform(),
        cores=os.cpu_count(), load=os.getloadavg(), node=subprocess.check_output(["node", "-v"], text=True).strip(),
        nativeSha256=hashlib.sha256(NATIVE.read_bytes()).hexdigest(),
        projectionSha256=hashlib.sha256(PROJECT.encode()).hexdigest(),
        columns=["wallMs", "cpuMs", "rssKiB"],
        summary=["min", "max", "p50", "p95", "p99"])), flush=True)
    hosts = HOSTS if options.host == "both" else [options.host]
    counts = [options.count] if options.count else [7, 100001]
    cases = CASES if options.case == "all" else [options.case]
    # Alternate the first trial across cases too, balancing the odd extra pair.
    for index, (host, count, case) in enumerate(itertools.product(hosts, counts, cases)):
        order = ("separate", "integrated") if index % 2 == 0 else ("integrated", "separate")
        with tempfile.TemporaryDirectory(prefix="reviews-aliases-") as tmp:
            benchmark(Path(tmp), count, case, host, options.pairs, order)
