use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::fs;
use std::path::PathBuf;
use std::process::{Command, Output};

struct Packet {
    dir: PathBuf,
    pin: String,
    parts: Vec<[String; 2]>,
}

impl Packet {
    fn new(
        label: &str,
        host: &str,
        source: &[Value],
        candidate: &[Value],
        inventory: &[Value],
        page_size: usize,
    ) -> Self {
        let dir =
            std::env::temp_dir().join(format!("ratings-coverage-{label}-{}", std::process::id()));
        fs::create_dir(&dir).unwrap();
        let write = |name: &str, value: Value| {
            let bytes = serde_json::to_vec(&value).unwrap();
            fs::write(dir.join(name), &bytes).unwrap();
            hex::encode(Sha256::digest(bytes))
        };
        let mut parts = Vec::new();
        let mut pages = |name: &str, rows: &[Value]| {
            let mut chunks = rows.chunks(page_size);
            let mut pins = vec![write(name, json!(chunks.next().unwrap()))];
            for (i, chunk) in chunks.enumerate() {
                let file = format!("{name}-{i}");
                pins.push(write(&file, json!(chunk)));
                parts.push([format!("--{name}-part"), file]);
            }
            pins
        };
        let source = pages("source", source);
        let candidate = pages("candidate", candidate);
        let inventory = pages("inventory", inventory);
        let (version, catalog) = if inventory.len() == 1 {
            ("v1", json!(inventory[0]))
        } else {
            ("v2", json!(inventory))
        };
        let pin = write(
            "receipt",
            json!({
                "schema":format!("archway.reviews.rating-files.{version}"),"vendor":"judgeme","host":host,
                "account":"private-account","store":"private-store",
                "tenantId":"019b65a7-a1d9-74a1-b33d-aa81f04e4200",
                "lifecycleGeneration":"1","cutoffUnixMs":123456789,
                "source":source,"candidate":candidate,"inventory":catalog
            }),
        );
        Self { dir, pin, parts }
    }

    fn invoke(&self, approval: &[&str], flags: &[&str]) -> Output {
        let mut cmd = Command::new(env!("CARGO_BIN_EXE_reviews-ratings"));
        cmd.current_dir(&self.dir)
            .args(["source", "candidate"])
            .args(approval)
            .args(flags)
            .args(self.parts.iter().flatten())
            .output()
            .unwrap()
    }

    fn run(&self, flags: &[&str]) -> Output {
        self.invoke(
            &[
                "--inventory",
                "inventory",
                "--receipt",
                "receipt",
                &self.pin,
            ],
            flags,
        )
    }

    fn check(&self, below: &str, coverage: Value) -> Value {
        let matched = !coverage.is_null();
        let read = |flags: &[&str]| {
            let out = self.run(flags);
            assert_eq!(out.status.code(), Some(i32::from(!matched)), "{flags:?}");
            assert!(out.stderr.is_empty());
            serde_json::from_slice::<Value>(&out.stdout).unwrap()
        };
        let summary = read(&["--summary"]);
        assert_eq!(summary["receiptSha256"], self.pin);
        assert_eq!(summary["matched"], matched);
        assert_eq!(
            read(&["--coverage-below", below]),
            json!({"schema":"archway.reviews.rating-coverage.v1","summary":summary,"coverage":coverage})
        );
        summary
    }
}

impl Drop for Packet {
    fn drop(&mut self) {
        for name in ["source", "candidate", "inventory", "receipt"]
            .into_iter()
            .chain(self.parts.iter().map(|[_, file]| file.as_str()))
        {
            let _ = fs::remove_file(self.dir.join(name));
        }
        let _ = fs::remove_dir(&self.dir);
    }
}

fn inventory(rows: &[Value]) -> Vec<Value> {
    rows.iter()
        .map(|r| json!({"scope":r["scope"],"id":r["id"]}))
        .collect()
}

#[track_caller]
fn reject(out: Output) {
    assert_eq!(out.status.code(), Some(2));
    assert!(out.stdout.is_empty());
    let error = String::from_utf8(out.stderr).unwrap();
    assert!(!error.contains("private") && !error.contains("product/"));
}

#[test]
fn counts_only_observed_products_and_selects_eight_by_count_then_ascii_across_pages() {
    let mut rows = vec![
        json!({"scope":"store","id":"zero","stars":[0,0,0,0,0]}),
        json!({"scope":"group","id":"zero","stars":[0,0,0,0,0]}),
        json!({"scope":"product","id":"exact","stars":[1,1,1,1,0]}),
        json!({"scope":"product","id":"gid://item/1","stars":[0,0,0,0,1]}),
    ];
    for id in ["a", "Z", "A", "C", "2", "B", "10", "09"] {
        rows.push(json!({"scope":"product","id":id,"stars":[1,0,0,0,1]}));
    }
    rows.push(json!({"scope":"product","id":"zero","stars":[0,0,0,0,0]}));
    let mut candidate = rows.clone();
    candidate.reverse();
    let mut catalog = inventory(&rows);
    catalog.rotate_left(3);
    for host in ["shopify", "commerce"] {
        let packet = Packet::new(host, host, &rows, &candidate, &catalog, 3);
        let summary = packet.check(
            "4",
            json!({
                "below":4,"products":11,"zero":1,"belowThreshold":10,"examples":[
                    {"subject":"product/zero","reviews":0},
                    {"subject":"product/gid://item/1","reviews":1},
                    {"subject":"product/09","reviews":2},
                    {"subject":"product/10","reviews":2},
                    {"subject":"product/2","reviews":2},
                    {"subject":"product/A","reviews":2},
                    {"subject":"product/B","reviews":2},
                    {"subject":"product/C","reviews":2}
                ]
            }),
        );
        assert_eq!(summary["subjects"], 13);
        packet.check(
            "1",
            json!({
                "below":1,"products":11,"zero":1,"belowThreshold":1,
                "examples":[{"subject":"product/zero","reviews":0}]
            }),
        );
        rows.reverse();
        candidate.reverse();
        catalog.reverse();
    }
}

#[test]
fn withholds_all_product_results_on_any_difference_including_an_absent_zero_or_changed_group() {
    let zero = json!({"scope":"product","id":"private-zero","stars":[0,0,0,0,0]});
    let group = json!({"scope":"group","id":"private-group","stars":[1,0,0,0,0]});
    let both = [group, zero];
    let catalog = inventory(&both);
    let changed = [
        json!({"scope":"group","id":"private-group","stars":[0,0,0,0,1]}),
        both[1].clone(),
    ];
    for (reason, left, right, expected) in [
        ("missingFromBoth", &both[..1], &both[..1], &catalog[..]),
        ("unexpected", &both[..], &both[..], &catalog[..1]),
        ("missingInCandidate", &both[..], &both[..1], &catalog[..]),
        ("onlyInCandidate", &both[..1], &both[..], &catalog[..]),
        ("ratingDelta", &both[..], &changed[..], &catalog[..]),
    ] {
        let packet = Packet::new(reason, "shopify", left, right, expected, 1);
        let summary = packet.check("2", Value::Null);
        assert_eq!(summary[reason], 1);
    }
    let packet = Packet::new(
        "groups",
        "shopify",
        &both[..1],
        &both[..1],
        &catalog[..1],
        1,
    );
    packet.check(
        "1",
        json!({"below":1,"products":0,"zero":0,"belowThreshold":0,"examples":[]}),
    );
}

#[test]
fn compares_exact_counts_at_the_safe_integer_limit_and_accepts_larger_bucket_sums() {
    let max = 9_007_199_254_740_991_i64;
    let rows = [
        json!({"scope":"product","id":"near","stars":[1,1,1,1,max - 5]}),
        json!({"scope":"product","id":"at","stars":[0,0,0,0,max]}),
        json!({"scope":"product","id":"above","stars":[max,max,max,max,max]}),
    ];
    let packet = Packet::new("integer", "commerce", &rows, &rows, &inventory(&rows), 3);
    packet.check(
        "9007199254740991",
        json!({
            "below":max,"products":3,"zero":0,"belowThreshold":1,
            "examples":[{"subject":"product/near","reviews":9_007_199_254_740_990_i64}]
        }),
    );
}

#[test]
fn rejects_unapproved_inputs_noncanonical_thresholds_and_conflicting_modes_without_output() {
    let rows = [json!({"scope":"product","id":"private-id","stars":[0,0,0,0,0]})];
    let packet = Packet::new("bad", "commerce", &rows, &rows, &inventory(&rows), 1);
    let flag = "--coverage-below";
    let mode = [flag, "2"];
    for n in [
        "",
        "0",
        "-1",
        "+1",
        "01",
        "1.0",
        "1e0",
        " 1",
        "1 ",
        "9007199254740992",
        "18446744073709551616",
    ] {
        reject(packet.run(&[flag, n]));
    }
    reject(packet.run(&[flag]));
    for other in [
        &mode[..],
        &["--summary"],
        &["--triage"],
        &["--explain", "product/private-id"],
        &["--explain-batch", "product/private-id"],
    ] {
        reject(packet.run(&[&mode[..], other].concat()));
        reject(packet.run(&[other, &mode[..]].concat()));
    }
    reject(packet.invoke(&["--inventory", "inventory"], &mode));
    reject(packet.invoke(&["--receipt", "receipt", &packet.pin], &mode));
    let wrong_pin = "0".repeat(64);
    reject(packet.invoke(
        &[
            "--inventory",
            "inventory",
            "--receipt",
            "receipt",
            &wrong_pin,
        ],
        &mode,
    ));
    fs::write(packet.dir.join("candidate"), format!("{}\n", json!(rows))).unwrap();
    reject(packet.run(&mode));
}

#[test]
fn checks_page_order_and_the_page_cap_even_with_valid_digests() {
    let rows: Vec<_> = (0..65)
        .map(|n| json!({"scope":"product","id":n.to_string(),"stars":[1,0,0,0,0]}))
        .collect();
    let mode = ["--coverage-below", "1"];
    let mut packet = Packet::new(
        "limit",
        "commerce",
        &rows[..64],
        &rows[..64],
        &inventory(&rows[..64]),
        1,
    );
    packet.check(
        "1",
        json!({"below":1,"products":64,"zero":0,"belowThreshold":0,"examples":[]}),
    );
    packet.parts.swap(0, 1);
    reject(packet.run(&mode));
    let too_many = Packet::new("excess", "commerce", &rows, &rows, &inventory(&rows), 1);
    reject(too_many.run(&mode));
}
