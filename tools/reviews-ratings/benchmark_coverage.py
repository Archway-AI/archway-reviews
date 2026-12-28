"""Compare a single verified coverage pass to a summary and a separate Node projection."""
import argparse
import hashlib
import json
import platform
import subprocess
import tempfile
from pathlib import Path

from benchmark import NATIVE, fixture, measure, stats, summary_bytes

# Only the generated, single-source, small-integer fixture runs this projection.
# It is timed after a successful native comparison, never used as a release check.
PROJECT = """
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
const [path, approved, threshold] = process.argv.slice(1);
const bytes = readFileSync(path);
if (createHash("sha256").update(bytes).digest("hex") !== approved) throw Error("fixture changed");
const below = Number(threshold);
const examples = [];
let products = 0, zero = 0, belowThreshold = 0;
for (const { scope, id, stars } of JSON.parse(bytes)) {
  if (scope !== "product") continue;
  products++;
  const reviews = stars.reduce((a, b) => a + b, 0);
  if (reviews === 0) zero++;
  if (reviews >= below) continue;
  belowThreshold++;
  const subject = "product/" + id;
  const position = examples.findIndex(x =>
    x.reviews > reviews || (x.reviews === reviews && x.subject > subject));
  if (position >= 0) examples.splice(position, 0, { subject, reviews });
  else if (examples.length < 8) examples.push({ subject, reviews });
  if (examples.length > 8) examples.pop();
}
console.log(JSON.stringify({ below, products, zero, belowThreshold, examples }, null, 2));
"""


def encode(data):
    return (json.dumps(data, indent=2) + "\n").encode()


def benchmark(directory, count, case, threshold, pairs, vendor, host):
    zero_products = 0
    if case == "approved-match":
        zero_products = 1 if count < 10 else (3 if threshold == 10 else 12)
    args, status, full = fixture(directory, count, case, vendor=vendor, host=host,
                                 zero_products=zero_products)
    summary = summary_bytes(json.loads(full))
    expected = None
    if status == 0:
        products = sorted((sum(row["stars"]), "product/" + row["id"])
                          for row in json.loads(Path(args[0]).read_bytes())
                          if row["scope"] == "product")
        low = [(n, key) for n, key in products if n < threshold]
        expected = dict(below=threshold, products=len(products), zero=sum(n == 0 for n, _ in low),
                        belowThreshold=len(low),
                        examples=[dict(subject=key, reviews=n) for n, key in low[:8]])
        assert expected["zero"] == zero_products and expected["belowThreshold"] >= zero_products
    report = encode(dict(schema="archway.reviews.rating-coverage.v1",
                         summary=json.loads(summary), coverage=expected))
    receipt = json.loads(Path(args[5]).read_bytes())
    assert len(receipt["source"]) == 1
    projection = [args[0], receipt["source"][0], str(threshold)]
    trials = {key: [] for key in ("summary", "separate", "integrated")}
    for run in range(pairs + 2):
        for engine in (("integrated", "separate") if run % 2 else ("separate", "integrated")):
            if engine == "integrated":
                options = [*args[:7], "--coverage-below", str(threshold), *args[7:]]
                sample = measure([str(NATIVE)], options, status, report)
            else:
                options = [*args[:7], "--summary", *args[7:]]
                sample = measure([str(NATIVE)], options, status, summary)
                if run >= 2:
                    trials["summary"].append(sample)
                if expected is not None:
                    extra = measure(["node", "--input-type=module", "-e", PROJECT],
                                    projection, 0, encode(expected))
                    sample = [round(sample[0]+extra[0], 3), round(sample[1]+extra[1], 3),
                              max(sample[2], extra[2])]
            if run >= 2:
                trials[engine].append(sample)
    print(json.dumps(dict(subjects=count, case=case, below=threshold, host=host, vendor=vendor,
                          status=status, explicitZeros=zero_products,
                          outputBytes=len(report), samples=trials,
                          results={k: [stats(series) for series in zip(*v)]
                                   for k, v in trials.items()})), flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--pairs", type=int, default=101)
    options = parser.parse_args()
    if not 5 <= options.pairs <= 250:
        parser.error("--pairs must be in [5, 250]")
    print(json.dumps(dict(pairs=options.pairs, warmups=2, platform=platform.platform(),
                          nativeSha256=hashlib.sha256(NATIVE.read_bytes()).hexdigest(),
                          node=subprocess.check_output(["node", "-v"], text=True).strip(),
                          columns=["elapsedMs", "cpuMs", "peakKiB"],
                          summary=["min", "max", "p50", "p95", "p99"])), flush=True)
    for scenario in [(7, "approved-match", 10, "judgeme", "commerce"),
                     (100001, "approved-match", 10, "yotpo", "shopify"),
                     (100001, "approved-match", 100, "okendo", "commerce"),
                     (100001, "approved", 10, "judgeme", "shopify")]:
        with tempfile.TemporaryDirectory(prefix="reviews-coverage-") as tmp:
            count, case, threshold, vendor, host = scenario
            benchmark(Path(tmp), count, case, threshold, options.pairs, vendor, host)
