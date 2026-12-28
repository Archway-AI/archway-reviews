"""Byte-check a four-stream control against two separately pinned native summaries."""
import argparse
import hashlib
import json
import tempfile
from pathlib import Path

from benchmark import NATIVE, fixture, measure, stats, summary_bytes


def encode(report):
    return (json.dumps(report, indent=2) + "\n").encode()


def write(path, value):
    data = json.dumps(value, separators=(",", ":")).encode()
    path.write_bytes(data)
    return hashlib.sha256(data).hexdigest()


def independent_counts(rows, scenario):
    # Reordering ensures exact counts can agree across different file bytes.
    counts = list(reversed(rows))
    if scenario == "disjoint":
        return [dict(row, id=row["id"] + "-control") for row in counts]
    if scenario == "opposing":
        # The whole-file histogram stays unchanged even though two products differ.
        a, b = [i for i, row in enumerate(counts) if row["scope"] == "product"][:2]
        assert counts[a]["stars"] != counts[b]["stars"]
        counts[a], counts[b] = (dict(counts[a], stars=counts[b]["stars"]),
                                dict(counts[b], stars=counts[a]["stars"]))
    return counts


def compare(rows, counts, pin):
    # B.source = control, B.candidate = A.source. The catalog here is exactly A.source.
    def buckets(data):
        return {(r["scope"], r["id"]): r["stars"] for r in data}

    control, source = buckets(counts), buckets(rows)
    common = control.keys() & source.keys()
    changes = [(control[k], source[k]) for k in common if control[k] != source[k]]
    by_star = [sum(a[i] != b[i] for a, b in changes) for i in range(5)]
    missing, extra = len(source) - len(common), len(control) - len(common)
    matched = not (missing or extra or changes)
    fields = dict(ratingDelta=len(changes), changedSubjectsByStar=by_star)
    summary = dict(schema="archway.reviews.rating-summary.v1", receiptSha256=pin,
                   matched=matched, subjects=len(source) + extra, inventorySubjects=len(source),
                   missingFromBoth=0, unexpected=extra, missingInCandidate=extra,
                   onlyInCandidate=missing, **fields)
    result = dict(receiptSha256=pin, matchesSource=matched, subjects=len(control),
                  missingFromControl=missing, onlyInControl=extra, **fields)
    return summary, result


def workloads(root, size, case, vendor, host, pages):
    args, status, full = fixture(root, size, "approved-match", vendor=vendor, host=host)
    approved = json.loads(Path(args[5]).read_bytes())
    assert status == 0 and len(approved["source"]) == 1
    rows = json.loads(Path(args[0]).read_bytes())
    counts = independent_counts(rows, case)
    paths = [str(root / f"control-{i}") for i in range(pages)]
    digests = [write(Path(path), counts[i::pages]) for i, path in enumerate(paths)]
    second = dict(approved, source=digests, candidate=approved["source"])
    receipt = root / "control-receipt"
    pin = write(receipt, second)
    check, control = compare(rows, counts, pin)
    expected = summary_bytes(json.loads(full))
    joint = dict(schema="archway.reviews.rating-control.v1", matched=check["matched"],
                 independenceVerified=False, summary=json.loads(expected), control=control)
    status = int(not check["matched"])
    assert status == int(case != "match")
    pair = [str(receipt), pin]
    # Reuse the approved catalog and the exact source pages, without any A.candidate flags.
    first = [*args[:7], "--summary", *args[7:]]
    other = [paths[0], args[0], *args[2:5], *pair, "--summary"]
    both = [*args[:7], "--control", paths[0], *pair, *args[7:]]
    for path in paths[1:]:
        other.extend(["--source-part", path])
        both.extend(["--control-part", path])
    return {"two": [(first, 0, expected), (other, status, encode(check))],
            "one": [(both, status, encode(joint))]}


def benchmark(size, case, vendor, host, pages, pairs):
    with tempfile.TemporaryDirectory() as directory:
        modes = workloads(Path(directory), size, case, vendor, host, pages)
        samples = {name: [] for name in modes}
        for i in range(-2, pairs):
            for mode in (modes if i % 2 == 0 else reversed(modes)):
                calls = [measure([str(NATIVE)], *job) for job in modes[mode]]
                if i >= 0:
                    wall, cpu, rss = zip(*calls)
                    samples[mode].append([round(sum(wall), 3), round(sum(cpu), 3), max(rss)])
        wins = sum(one[0] < two[0] for one, two in zip(samples["one"], samples["two"]))
        print(json.dumps(dict(subjects=size, case=case, vendor=vendor, host=host, pages=pages,
                              pairs=pairs, faster=wins, expectedExit=modes["one"][0][1],
                              outputBytes={k: sum(len(x[2]) for x in v) for k, v in modes.items()},
                              samples=samples,
                              stats={k: dict(zip(("wallMs", "cpuMs", "rssKiB"), map(stats, zip(*v))))
                                     for k, v in samples.items()})), flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--pairs", type=int, default=21)
    options = parser.parse_args()
    if not 1 <= options.pairs <= 101:
        parser.error("choose 1 through 101 pairs")
    benchmark(7, "opposing", "okendo", "shopify", 2, options.pairs)
    benchmark(100001, "match", "judgeme", "commerce", 1, options.pairs)
    benchmark(100001, "opposing", "yotpo", "shopify", 64, options.pairs)
    benchmark(100001, "disjoint", "okendo", "commerce", 8, options.pairs)
