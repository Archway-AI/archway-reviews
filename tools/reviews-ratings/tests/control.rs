use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::fs;
use std::path::PathBuf;
use std::process::{Command, Output};

fn row(scope: &str, id: &str, stars: [i64; 5]) -> Value {
    json!({"scope":scope,"id":format!("private-{id}"),"stars":stars})
}

struct Packet {
    dir: PathBuf,
    a: Value,
    b: Value,
    parts: Vec<[String; 2]>,
}

impl Packet {
    fn new(
        label: &str,
        source: &[Value],
        candidate: &[Value],
        catalog: &[Value],
        control: &[Value],
        page_sizes: [usize; 4],
    ) -> Self {
        let dir =
            std::env::temp_dir().join(format!("ratings-control-{label}-{}", std::process::id()));
        fs::create_dir(&dir).unwrap();
        let mut packet = Self {
            dir,
            a: Value::Null,
            b: Value::Null,
            parts: Vec::new(),
        };
        let inventory: Vec<_> = catalog
            .iter()
            .map(|r| json!({"scope":r["scope"],"id":r["id"]}))
            .collect();
        let mut pages = |name: &str, rows: &[Value], size: usize| {
            rows.chunks(size)
                .enumerate()
                .map(|(i, chunk)| {
                    let file = format!("private-{name}-{i}");
                    if i > 0 {
                        packet.parts.push([format!("--{name}-part"), file.clone()]);
                    }
                    packet.write(&file, &serde_json::to_vec(chunk).unwrap())
                })
                .collect::<Vec<_>>()
        };
        let control = pages("control", control, page_sizes[3]);
        let source = pages("source", source, page_sizes[0]);
        let candidate = pages("candidate", candidate, page_sizes[1]);
        let inventory = pages("inventory", &inventory, page_sizes[2]);
        let (version, catalog) = if inventory.len() == 1 {
            ("v1", json!(inventory[0]))
        } else {
            ("v2", json!(inventory))
        };
        packet.a = json!({
            "schema":format!("archway.reviews.rating-files.{version}"),
            "host":"shopify","vendor":"judgeme","store":"private-store","account":"private-account",
            "tenantId":"019b65a7-a1d9-74a1-b33d-aa81f04e4200","lifecycleGeneration":"1",
            "cutoffUnixMs":123456789,"source":source,"candidate":candidate,"inventory":catalog
        });
        packet.b = packet.a.clone();
        packet.b["source"] = json!(control);
        packet.b["candidate"] = json!(source);
        packet
    }

    fn write(&self, name: &str, bytes: &[u8]) -> String {
        fs::write(self.dir.join(name), bytes).unwrap();
        hex::encode(Sha256::digest(bytes))
    }

    fn pins(&self) -> [String; 2] {
        [
            self.write("private-a", &serde_json::to_vec(&self.a).unwrap()),
            self.write("private-b", &serde_json::to_vec(&self.b).unwrap()),
        ]
    }

    fn invoke(&self, flags: &[&str]) -> Output {
        Command::new(env!("CARGO_BIN_EXE_reviews-ratings"))
            .current_dir(&self.dir)
            .args(["private-source-0", "private-candidate-0"])
            .args(flags)
            .args(
                self.parts
                    .iter()
                    .filter(|[flag, _]| flag != "--control-part" || flags.contains(&"--control"))
                    .flatten(),
            )
            .output()
            .unwrap()
    }

    fn run(&self) -> Output {
        let [a, b] = self.pins();
        self.invoke(&[
            "--inventory",
            "private-inventory-0",
            "--receipt",
            "private-a",
            &a,
            "--control",
            "private-control-0",
            "private-b",
            &b,
        ])
    }

    // The original summary must survive byte for byte, including field order.
    #[track_caller]
    fn check(
        &self,
        subjects: usize,
        missing: usize,
        only: usize,
        delta: usize,
        stars: [usize; 5],
    ) -> Value {
        let [a, b] = self.pins();
        let original = self.invoke(&[
            "--inventory",
            "private-inventory-0",
            "--receipt",
            "private-a",
            &a,
            "--summary",
        ]);
        let summary: Value = serde_json::from_slice(&original.stdout).unwrap();
        assert_eq!(summary["receiptSha256"], a);
        let summary_matches = summary["matched"].as_bool().unwrap();
        assert_eq!(original.status.code(), Some(i32::from(!summary_matches)));
        assert!(original.stderr.is_empty());
        let matches_source = missing == 0 && only == 0 && delta == 0;
        let matched = summary_matches && matches_source;
        let out = self.run();
        assert_eq!(out.status.code(), Some(i32::from(!matched)));
        assert!(out.stderr.is_empty());
        let original = std::str::from_utf8(&original.stdout)
            .unwrap()
            .strip_suffix('\n')
            .unwrap()
            .replace('\n', "\n  ");
        let stars = serde_json::to_string_pretty(&stars)
            .unwrap()
            .replace('\n', "\n    ");
        let expected = format!(
            r#"{{
  "schema": "archway.reviews.rating-control.v1",
  "matched": {matched},
  "independenceVerified": false,
  "summary": {original},
  "control": {{
    "receiptSha256": "{b}",
    "matchesSource": {matches_source},
    "subjects": {subjects},
    "missingFromControl": {missing},
    "onlyInControl": {only},
    "ratingDelta": {delta},
    "changedSubjectsByStar": {stars}
  }}
}}
"#
        );
        assert_eq!(String::from_utf8(out.stdout).unwrap(), expected);
        assert!(!expected.contains("private"));
        summary
    }
}

impl Drop for Packet {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.dir);
    }
}

#[track_caller]
fn reject(out: Output) {
    assert_eq!(out.status.code(), Some(2));
    assert!(out.stdout.is_empty());
    let error = String::from_utf8(out.stderr).unwrap();
    assert!(!error.is_empty());
    for sensitive in [
        "private",
        "ratings-control-",
        "019b65a7",
        "123456789",
        "judgeme",
        "shopify",
        "product/",
        "group/",
        "store/",
    ] {
        assert!(!error.contains(sensitive));
    }
    assert!(
        !error
            .as_bytes()
            .windows(64)
            .any(|s| s.iter().all(u8::is_ascii_hexdigit))
    );
}

#[test]
fn holds_identical_wrong_exports_even_when_totals_and_averages_cancel() {
    let extremes = [1, 0, 0, 0, 1];
    let middle = [0, 1, 0, 1, 0];
    let rows = [
        row("product", "shared", extremes),
        row("group", "shared", middle),
    ];
    let control = [
        row("group", "shared", extremes),
        row("product", "shared", middle),
    ];
    let packet = Packet::new("cancel", &rows, &rows, &rows, &control, [1, 2, 1, 2]);
    let summary = packet.check(2, 0, 0, 2, [2, 2, 0, 2, 2]);
    assert_eq!(summary["matched"], true);
    assert_eq!(summary["ratingDelta"], 0);
}

#[test]
fn compares_with_source_before_candidate_and_keeps_control_keys_out_of_inventory() {
    let max = 9_007_199_254_740_991;
    let source = [
        row("store", "shop", [max; 5]),
        row("product", "zero", [0; 5]),
    ];
    let candidate = [
        row("store", "shop", [max, max, max - 7, max, max]),
        row("group", "new", [0; 5]),
    ];
    let inventory = [
        source[0].clone(),
        source[1].clone(),
        candidate[1].clone(),
        row("product", "absent", [0; 5]),
    ];
    let control = [
        candidate[0].clone(),
        candidate[1].clone(),
        inventory[3].clone(),
        row("product", "extra", [1; 5]),
    ];
    let packet = Packet::new(
        "keys",
        &source,
        &candidate,
        &inventory,
        &control,
        [2, 1, 2, 1],
    );
    let summary = packet.check(4, 1, 3, 1, [0, 0, 1, 0, 0]);
    assert_eq!(summary["subjects"], 3);
    assert_eq!(summary["missingFromBoth"], 1);
    assert_eq!(summary["onlyInCandidate"], 1);
    assert_eq!(summary["missingInCandidate"], 1);
    assert_eq!(summary["unexpected"], 0);
    let agrees = Packet::new(
        "source-only",
        &source,
        &candidate,
        &inventory,
        &source,
        [2, 1, 2, 2],
    );
    assert_eq!(agrees.check(2, 0, 0, 0, [0; 5]), summary);
    for (label, rows, missing, only) in [
        ("missing", &source[..1], 1, 0),
        ("additional", &inventory[..3], 0, 1),
    ] {
        let packet = Packet::new(label, &source, &source, &source, rows, [2; 4]);
        assert_eq!(
            packet.check(rows.len(), missing, only, 0, [0; 5])["matched"],
            true
        );
    }
}

#[test]
fn normalizes_single_page_receipts_without_claiming_independence_even_for_shared_files() {
    let rows = [row("product", "zero", [0; 5])];
    for (host, vendor) in [("commerce", "yotpo"), ("shopify", "okendo")] {
        let mut packet = Packet::new(host, &rows, &rows, &rows, &rows, [1; 4]);
        for receipt in [&mut packet.a, &mut packet.b] {
            receipt["host"] = json!(host);
            receipt["vendor"] = json!(vendor);
        }
        let single = packet.a["inventory"].clone();
        packet.b["schema"] = json!("archway.reviews.rating-files.v2");
        packet.b["inventory"] = json!([single]);
        for _ in 0..2 {
            assert_eq!(packet.check(1, 0, 0, 0, [0; 5])["matched"], true);
            let [a, b] = packet.pins();
            let shared = packet.invoke(&[
                "--inventory",
                "private-inventory-0",
                "--receipt",
                "private-a",
                &a,
                "--control",
                "private-source-0",
                "private-b",
                &b,
            ]);
            assert!(shared.status.success());
            assert_eq!(shared.stdout, packet.run().stdout);
            std::mem::swap(&mut packet.a, &mut packet.b);
        }
    }
}

#[test]
fn rejects_validly_repinned_but_unrelated_receipts_and_reordered_pages() {
    let rows = [row("product", "one", [1; 5]), row("product", "two", [2; 5])];
    let mut packet = Packet::new("scope", &rows, &rows, &rows, &rows, [1, 2, 1, 1]);
    packet.check(2, 0, 0, 0, [0; 5]);
    let original = packet.b.clone();
    for (key, replacement) in [
        ("host", json!("commerce")),
        ("vendor", json!("okendo")),
        ("account", json!("private-other")),
        ("store", json!("private-other")),
        ("tenantId", json!("019b65a7-a1d9-74a1-b33d-aa81f04e4201")),
        ("lifecycleGeneration", json!("2")),
        ("cutoffUnixMs", json!(123456790)),
        ("candidate", packet.a["candidate"].clone()),
        (
            "candidate",
            json!([original["candidate"][1], original["candidate"][0]]),
        ),
        (
            "inventory",
            json!([original["inventory"][1], original["inventory"][0]]),
        ),
        ("inventory", json!([original["inventory"][0]])),
        ("source", json!([original["source"][0]])),
        ("source", json!([original["source"][0], "A".repeat(64)])),
    ] {
        packet.b[key] = replacement;
        reject(packet.run());
        packet.b = original.clone();
    }
    for file in [
        "private-control-1",
        "private-source-1",
        "private-candidate-0",
        "private-inventory-1",
    ] {
        let path = packet.dir.join(file);
        let bytes = fs::read(&path).unwrap();
        fs::write(&path, [&bytes[..], b"\n"].concat()).unwrap();
        reject(packet.run());
        fs::write(path, bytes).unwrap();
    }
}

#[test]
fn rejects_unapproved_invocations_unknown_options_conflicting_modes_and_wrong_pins() {
    let rows = [row("product", "id", [1; 5])];
    let mut packet = Packet::new("args", &rows, &rows, &rows, &rows, [1; 4]);
    packet.b["schema"] = json!("archway.reviews.rating-files.v2");
    packet.b["inventory"] = json!([packet.a["inventory"]]);
    let [a, b] = packet.pins();
    let approval = [
        "--inventory",
        "private-inventory-0",
        "--receipt",
        "private-a",
        a.as_str(),
    ];
    let mode = ["--control", "private-control-0", "private-b", b.as_str()];
    let run = |flags: &[&str]| packet.invoke(&[&approval[..], flags].concat());
    for n in 1..mode.len() {
        reject(run(&mode[..n]));
    }
    reject(packet.invoke(&mode));
    reject(packet.invoke(&[&approval[..2], &mode[..]].concat()));
    reject(packet.invoke(&[&approval[2..], &mode[..]].concat()));
    reject(run(&["--control-part", "private-control-0"]));
    reject(run(&[&mode[..], &["--control-part"]].concat()));
    reject(run(&[&mode[..3], &[a.as_str()]].concat()));
    reject(packet.invoke(&[&approval[..4], &[b.as_str()], &mode[..]].concat()));
    for other in [
        &mode[..],
        &["--unknown", "private-id"],
        &["--summary"],
        &["--triage"],
        &["--coverage-below", "2"],
        &["--explain", "product/private-id"],
        &["--explain-batch", "product/private-id"],
    ] {
        reject(run(&[&mode[..], other].concat()));
        reject(run(&[other, &mode[..]].concat()));
    }
}

#[test]
fn rejects_bad_buckets_unsafe_keys_and_duplicate_decoded_controls_even_across_pages() {
    let rows = [row("product", "id", [1; 5])];
    let mut packet = Packet::new("invalid", &rows, &rows, &rows, &rows, [1; 4]);
    for bad in [
        json!([]),
        json!([null]),
        json!([{"scope":"product","id":"private-id"}]),
        json!([{"scope":"product","id":"private-id","stars":null}]),
        json!([{"scope":"product","id":"private-id","stars":[0,1,2,3]}]),
        json!([{"scope":"product","id":"private-id","stars":[0,1,2,3,4,5]}]),
        json!([{"scope":"product","id":"private-id","stars":[0,1,2,3,4.5]}]),
        json!([row("store", "id", [-1; 5])]),
        json!([row("product", "id", [9_007_199_254_740_992; 5])]),
        json!([row("other", "id", [1; 5])]),
        json!([row("product", "unsafe id", [1; 5])]),
        json!([rows[0], rows[0]]),
    ] {
        let pin = packet.write("private-control-0", &serde_json::to_vec(&bad).unwrap());
        packet.b["source"] = json!([pin]);
        reject(packet.run());
    }
    for id in ["id", "extra"] {
        let duplicate = [row("product", id, [1; 5]), row("product", id, [0; 5])];
        let mut packet = Packet::new(id, &rows, &rows, &rows, &duplicate, [1; 4]);
        let escaped = json!(&duplicate[1..])
            .to_string()
            .replace("private-", r"privat\u0065-");
        let pin = packet.write("private-control-1", escaped.as_bytes());
        packet.b["source"][1] = json!(pin);
        reject(packet.run());
    }
}

#[test]
fn enforces_the_control_page_bound_and_order_independently_of_the_other_three_streams() {
    let rows: Vec<_> = (0..65)
        .map(|n| row("product", &n.to_string(), [n; 5]))
        .collect();
    let first = &rows[..64];
    let mut packet = Packet::new("limit", first, first, first, first, [64, 64, 64, 1]);
    assert_eq!(packet.check(64, 0, 0, 0, [0; 5])["matched"], true);
    packet.parts.swap(0, 62);
    reject(packet.run());
    packet.parts.swap(0, 62);
    packet.parts.pop().unwrap();
    reject(packet.run());
    let excess = Packet::new("excess", &rows, &rows, &rows, &rows, [65, 65, 65, 1]);
    reject(excess.run());
}

// Apply limits to the whole control stream even when individual pages fit.
#[test]
fn bounds_distinct_control_keys_across_pages() {
    use std::fmt::Write;
    let source = [row("product", "0", [0; 5])];
    let mut packet = Packet::new("subjects", &source, &source, &source, &source, [1; 4]);
    let mut page = String::from("[");
    for n in 1..300_000 {
        if n > 1 {
            page.push(',');
        }
        write!(
            page,
            r#"{{"scope":"product","id":"private-{n}","stars":[0,0,0,0,0]}}"#
        )
        .unwrap();
    }
    page.push(']');
    let pin = packet.write("private-more", page.as_bytes());
    packet.b["source"].as_array_mut().unwrap().push(json!(pin));
    packet
        .parts
        .push(["--control-part".into(), "private-more".into()]);
    packet.check(300_000, 0, 299_999, 0, [0; 5]);
    page.pop();
    page.push_str(r#",{"scope":"product","id":"private-300000","stars":[0,0,0,0,0]}]"#);
    packet.b["source"][1] = json!(packet.write("private-more", page.as_bytes()));
    reject(packet.run());
}

#[test]
fn bounds_control_bytes_across_pages_even_with_valid_digests() {
    let rows = [row("product", "a", [0; 5]), row("product", "b", [0; 5])];
    let mut packet = Packet::new("bytes", &rows, &rows, &rows, &rows, [2, 2, 2, 1]);
    for (i, item) in rows.iter().enumerate() {
        let mut page = serde_json::to_vec(&[item]).unwrap();
        page.resize(32 * 1024 * 1024, b' ');
        packet.b["source"][i] = json!(packet.write(&format!("private-control-{i}"), &page));
    }
    packet.check(2, 0, 0, 0, [0; 5]);
    let mut page = fs::read(packet.dir.join("private-control-1")).unwrap();
    page.push(b' ');
    packet.b["source"][1] = json!(packet.write("private-control-1", &page));
    reject(packet.run());
}
