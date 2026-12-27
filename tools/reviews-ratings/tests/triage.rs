use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::fs;
use std::path::PathBuf;
use std::process::{Command, Output};

struct Fixture(PathBuf);

impl Fixture {
    fn new(label: &str) -> Self {
        let dir =
            std::env::temp_dir().join(format!("ratings-triage-{label}-{}", std::process::id()));
        fs::create_dir(&dir).unwrap();
        Self(dir)
    }

    fn write(&self, name: &str, value: &Value) -> String {
        let bytes = serde_json::to_vec(value).unwrap();
        fs::write(self.0.join(name), &bytes).unwrap();
        hex::encode(Sha256::digest(bytes))
    }

    fn pin(&self, source: &[Value], candidate: &[Value], inventory: &[Value]) -> String {
        let pages = |name: &str, rows: &[Value]| {
            let (first, last) = rows.split_at(rows.len() / 2);
            [
                self.write(name, &json!(first)),
                self.write(&format!("{name}2"), &json!(last)),
            ]
        };
        self.write(
            "receipt",
            &json!({
                "schema":"archway.reviews.rating-files.v2","vendor":"yotpo","host":"shopify",
                "account":"private-account","store":"private-store",
                "tenantId":"019b65a7-a1d9-74a1-b33d-aa81f04e4200",
                "lifecycleGeneration":"1","cutoffUnixMs":123456789,
                "source":pages("source", source), "candidate":pages("candidate", candidate),
                "inventory":pages("inventory", inventory)
            }),
        )
    }

    fn run(&self, pin: Option<&str>, flags: &[&str]) -> Output {
        let mut cmd = Command::new(env!("CARGO_BIN_EXE_reviews-ratings"));
        cmd.current_dir(&self.0)
            .args(["source", "candidate", "--inventory", "inventory"]);
        if let Some(pin) = pin {
            cmd.args(["--receipt", "receipt", pin]);
        }
        cmd.args(flags)
            .args([
                "--source-part",
                "source2",
                "--candidate-part",
                "candidate2",
                "--inventory-part",
                "inventory2",
            ])
            .output()
            .unwrap()
    }

    fn check(&self, pin: &str, matched: bool) -> Value {
        let read = |mode: &[&str]| {
            let out = self.run(Some(pin), mode);
            assert_eq!(out.status.code(), Some(i32::from(!matched)), "{mode:?}");
            assert!(out.stderr.is_empty());
            serde_json::from_slice::<Value>(&out.stdout).unwrap()
        };
        let full = read(&[]);
        let summary = read(&["--summary"]);
        assert_eq!(summary["receiptSha256"], pin);
        assert_eq!(summary["matched"], matched);
        let inventory = |category: &str| {
            full["inventory"][category]
                .as_array()
                .unwrap()
                .iter()
                .take(8)
                .collect::<Vec<_>>()
        };
        let differences = |reason: &str| {
            full["differences"]
                .as_array()
                .unwrap()
                .iter()
                .filter(|d| d["reason"] == reason)
                .take(8)
                .map(|d| &d["subject"])
                .collect::<Vec<_>>()
        };
        let triage = read(&["--triage"]);
        assert_eq!(
            triage,
            json!({
                "schema":"archway.reviews.rating-triage.v1", "summary":summary,
                "examples":{
                    "missingFromBoth":inventory("missingFromBoth"),
                    "unexpected":inventory("unexpected"),
                    "missingInCandidate":differences("missing_in_candidate"),
                    "onlyInCandidate":differences("only_in_candidate"),
                    "ratingDelta":differences("rating_delta")
                }
            })
        );
        triage
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        for file in [
            "source",
            "source2",
            "candidate",
            "candidate2",
            "inventory",
            "inventory2",
            "receipt",
        ] {
            let _ = fs::remove_file(self.0.join(file));
        }
        let _ = fs::remove_dir(&self.0);
    }
}

#[test]
fn selects_eight_keys_per_category_across_pages_independent_of_input_order_and_severity() {
    let fixture = Fixture::new("order");
    let equal = json!({"scope":"group","id":"0","stars":[1,0,0,0,0]});
    let mut source = vec![equal.clone()];
    let mut candidate = vec![equal];
    let mut inventory = vec![json!({"scope":"group","id":"1"})];
    for n in (1..=12).rev() {
        let id = n.to_string();
        let count = if n == 9 { 1_000_000 } else { 1 };
        source.push(json!({"scope":"group","id":id,"stars":[count,0,0,0,count]}));
        candidate.push(json!({"scope":"group","id":id,"stars":[0,count,0,count,0]}));
        source.push(json!({"scope":"product","id":id,"stars":[0,0,0,0,0]}));
        candidate.push(json!({"scope":"store","id":id,"stars":[0,0,0,0,0]}));
        inventory.extend([
            json!({"scope":"product","id":id}),
            json!({"scope":"store","id":id}),
            json!({"scope":"product","id":format!("missing/{id}")}),
        ]);
    }
    let pin = fixture.pin(&source, &candidate, &inventory);
    let report = fixture.check(&pin, false);
    let examples = &report["examples"];
    for (name, keys) in examples.as_object().unwrap() {
        assert_eq!(keys.as_array().unwrap().len(), 8, "{name}");
        assert_eq!(report["summary"][name], 12, "{name}");
    }
    // 0 is unexpected but equal, 1 is expected but changed, and 10 is both.
    let keys =
        |head: &str| [head, "10", "11", "12", "2", "3", "4", "5"].map(|id| format!("group/{id}"));
    assert_eq!(examples["unexpected"], json!(keys("0")));
    assert_eq!(examples["ratingDelta"], json!(keys("1")));
    source.reverse();
    candidate.rotate_left(5);
    inventory.reverse();
    let reordered = fixture.pin(&source, &candidate, &inventory);
    assert_ne!(pin, reordered);
    assert_eq!(fixture.check(&reordered, false)["examples"], *examples);

    // Even after every sample is full, an invalid row at the end must stop all output.
    inventory.push(json!({"scope":"product","id":"private-last","stars":[0,1,0,0,0]}));
    let invalid = fixture.pin(&source, &candidate, &inventory);
    let out = fixture.run(Some(&invalid), &["--triage"]);
    assert_eq!(out.status.code(), Some(2));
    assert!(out.stdout.is_empty());
    assert!(
        !String::from_utf8(out.stderr)
            .unwrap()
            .contains("private-last")
    );
}

#[test]
fn matched_inputs_have_no_examples_and_invalid_invocations_never_emit_partial_results() {
    let fixture = Fixture::new("checks");
    let rows = ["one", "two"].map(|id| json!({"scope":"product","id":id,"stars":[0,1,0,0,0]}));
    let mut inventory = ["one", "two"].map(|id| json!({"scope":"product","id":id}));
    let pin = fixture.pin(&rows, &rows, &inventory);
    let report = fixture.check(&pin, true);
    assert!(
        report["examples"]
            .as_object()
            .unwrap()
            .values()
            .all(|list| list.as_array().unwrap().is_empty())
    );

    let reject = |pin: Option<&str>, flags: &[&str]| {
        let out = fixture.run(pin, flags);
        assert_eq!(out.status.code(), Some(2), "{flags:?}");
        assert!(out.stdout.is_empty());
        let error = String::from_utf8(out.stderr).unwrap();
        assert!(!error.contains("private") && !error.contains("product/"));
    };
    let triage = ["--triage"];
    reject(None, &triage);
    reject(None, &["--receipt", "receipt", "--triage"]);
    reject(Some(&"0".repeat(64)), &triage);
    for mode in [
        &["--triage"][..],
        &["--summary"],
        &["--explain", "product/one"],
        &["--explain-batch", "product/one,product/two"],
    ] {
        reject(Some(&pin), &[&triage[..], mode].concat());
        reject(Some(&pin), &[mode, &triage[..]].concat());
    }
    // A valid but unapproved replacement must fail the page pin.
    fixture.write("inventory2", &json!([{"scope":"product","id":"other"}]));
    reject(Some(&pin), &triage);
    inventory[1] = inventory[0].clone();
    let duplicate = fixture.pin(&rows, &rows, &inventory);
    reject(Some(&duplicate), &triage);
}
