use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::fs;
use std::process::Command;

fn digest(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

#[test]
fn checks_bound_input_and_counts_changed_subjects_without_identifiers() {
    let dir = std::env::temp_dir().join(format!("ratings-summary-{}", std::process::id()));
    fs::create_dir(&dir).unwrap();
    let write = |file: &str, value: Value| {
        let bytes = value.to_string();
        fs::write(dir.join(file), &bytes).unwrap();
        digest(bytes.as_bytes())
    };
    let source = write(
        "source",
        json!([
            {"scope":"product","id":"private-id","stars":[1,0,0,0,1]},
            {"scope":"store","id":"store","stars":[0,1,0,1,0]},
            {"scope":"group","id":"old","stars":[0,0,0,0,0]}
        ]),
    );
    let candidate = write(
        "candidate",
        json!([
            {"scope":"product","id":"private-id","stars":[0,1,0,1,0]},
            {"scope":"store","id":"store","stars":[1,0,0,0,1]},
            {"scope":"group","id":"new","stars":[1,2,3,4,5]}
        ]),
    );
    let inventory = write(
        "catalog",
        json!([
            {"scope":"product","id":"private-id"},
            {"scope":"store","id":"store"},
            {"scope":"group","id":"old"}
        ]),
    );
    // Python hashlib.sha256 pins the exact file bytes independently, including a leading zero byte.
    fs::write(
        dir.join("extra"),
        br#"[{"scope":"store","id":"absent-317"}]"#,
    )
    .unwrap();
    let missing = "008ff87e0e72c1f9b5de506fecf45f4de5dca00272cbde4f19f660e23a3da4a7";
    let mut receipt = json!({
        "schema":"archway.reviews.rating-files.v2","vendor":"okendo","host":"commerce",
        "account":"private-account","store":"private-store",
        "tenantId":"019b65a7-a1d9-74a1-b33d-aa81f04e4200",
        "lifecycleGeneration":"1","cutoffUnixMs":123456789,
        "inventory":[inventory,missing],"source":[source],"candidate":[candidate]
    });
    let pin = write("receipt", receipt.clone());
    let run = |catalog: &str, args: &[&str]| {
        Command::new(env!("CARGO_BIN_EXE_reviews-ratings"))
            .current_dir(&dir)
            .args(["source", "candidate", "--inventory", catalog])
            .args(args)
            .output()
            .unwrap()
    };
    let args = [
        "--receipt",
        "receipt",
        &pin,
        "--summary",
        "--inventory-part",
        "extra",
    ];
    let result = run("catalog", &args);
    assert_eq!(result.status.code(), Some(1));
    assert!(result.stderr.is_empty());
    assert_eq!(
        serde_json::from_slice::<Value>(&result.stdout).unwrap(),
        json!({
            "schema":"archway.reviews.rating-summary.v1","receiptSha256":pin,
            "matched":false,"subjects":4,"inventorySubjects":4,
            "missingFromBoth":1,"unexpected":1,
            "missingInCandidate":1,"onlyInCandidate":1,
            "ratingDelta":2,"changedSubjectsByStar":[2,2,0,2,2]
        })
    );

    let invalid = |args: &[&str]| {
        let result = run("catalog", args);
        assert_eq!(result.status.code(), Some(2));
        assert!(result.stdout.is_empty());
        assert!(
            !String::from_utf8(result.stderr)
                .unwrap()
                .contains("private")
        );
    };
    invalid(&[
        "--receipt",
        "receipt",
        &pin.to_ascii_uppercase(),
        "--summary",
        "--inventory-part",
        "extra",
    ]);
    invalid(&["--summary"]);
    invalid(&args[..4]);
    invalid(&["--receipt", "receipt", &pin, "--summary", "--summary"]);
    fs::copy(dir.join("source"), dir.join("candidate")).unwrap();
    invalid(&args);
    receipt["candidate"] = receipt["source"].clone();
    let partial = write("partial", json!([{"scope":"store","id":"store"}]));
    for (file, catalog, absent, unexpected) in [
        ("catalog", json!([inventory, missing]), 1, 0),
        ("partial", json!([partial]), 0, 2),
    ] {
        receipt["inventory"] = catalog;
        let new_pin = write("receipt", receipt.clone());
        let mut flags = vec!["--receipt", "receipt", &new_pin, "--summary"];
        if absent == 1 {
            flags.extend(["--inventory-part", "extra"]);
        }
        let result = run(file, &flags);
        assert_eq!(result.status.code(), Some(1));
        let report: Value = serde_json::from_slice(&result.stdout).unwrap();
        assert_eq!(report["matched"], false);
        assert_eq!(report["missingFromBoth"], absent);
        assert_eq!(report["unexpected"], unexpected);
        assert_eq!(report["ratingDelta"], 0);
    }
    receipt["inventory"] = json!([inventory]);
    for generation in ["9223372036854775808", "9999999999999999999"] {
        receipt["lifecycleGeneration"] = json!(generation);
        let invalid_pin = write("receipt", receipt.clone());
        invalid(&["--receipt", "receipt", &invalid_pin, "--summary"]);
    }
    receipt["lifecycleGeneration"] = json!("9223372036854775807");
    let rebound = write("receipt", receipt);
    invalid(&args);
    let result = run("catalog", &["--receipt", "receipt", &rebound, "--summary"]);
    assert_eq!(result.status.code(), Some(0));
    let report: Value = serde_json::from_slice(&result.stdout).unwrap();
    assert_eq!(report["matched"], true);
    assert_eq!(report["receiptSha256"], rebound);
    assert_eq!(report["changedSubjectsByStar"], json!([0, 0, 0, 0, 0]));
    fs::remove_dir_all(dir).unwrap();
}
