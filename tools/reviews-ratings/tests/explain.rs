use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::fs;
use std::process::Command;

struct Fixture(std::path::PathBuf);

impl Drop for Fixture {
    fn drop(&mut self) {
        for file in [
            "source",
            "candidate",
            "catalog",
            "tail",
            "extra",
            "rest",
            "receipt",
        ] {
            let _ = fs::remove_file(self.0.join(file));
        }
        let _ = fs::remove_dir(&self.0);
    }
}

#[test]
fn traces_one_subject_and_still_checks_every_approved_page() {
    let dir = std::env::temp_dir().join(format!("reviews-explain-{}", std::process::id()));
    fs::create_dir(&dir).unwrap();
    let _fixture = Fixture(dir.clone());
    let write = |name: &str, rows: Value| {
        let bytes = serde_json::to_vec(&rows).unwrap();
        fs::write(dir.join(name), &bytes).unwrap();
        hex::encode(Sha256::digest(&bytes))
    };
    let max = 9_007_199_254_740_991_i64;
    let product = json!({"scope":"product","id":"a/b","stars":[max,max,max,max,max]});
    let source = write(
        "source",
        json!([product,{"scope":"store","id":"only","stars":[0,0,0,0,0]}]),
    );
    let tail = write(
        "tail",
        json!([{"scope":"group","id":"a/b","stars":[1,0,0,0,1]}]),
    );
    let candidate = write(
        "candidate",
        json!([product,{"scope":"group","id":"a/b","stars":[0,1,0,1,0]}]),
    );
    let extra = write(
        "extra",
        json!([{"scope":"store","id":"extra","stars":[1,2,3,4,5]}]),
    );
    let catalog = write(
        "catalog",
        json!([{"scope":"product","id":"a/b"},{"scope":"store","id":"only"}]),
    );
    let rest = write(
        "rest",
        json!([{"scope":"group","id":"absent"},{"scope":"group","id":"a/b"}]),
    );
    let mut receipt = json!({
        "schema":"archway.reviews.rating-files.v2","vendor":"okendo","host":"commerce",
        "account":"other-account","store":"other-store",
        "tenantId":"019b65a7-a1d9-74a1-b33d-aa81f04e4200",
        "lifecycleGeneration":"1","cutoffUnixMs":123456789,
        "inventory":[catalog,rest],"source":[source,tail],"candidate":[candidate,extra]
    });
    let pin = write("receipt", receipt.clone());
    let run = |args: &[&str]| {
        Command::new(env!("CARGO_BIN_EXE_reviews-ratings"))
            .current_dir(&dir)
            .args(["source", "candidate", "--inventory", "catalog"])
            .args(args)
            .args([
                "--source-part",
                "tail",
                "--inventory-part",
                "rest",
                "--candidate-part",
                "extra",
            ])
            .output()
            .unwrap()
    };
    let check = |key: &str| {
        let out = run(&["--receipt", "receipt", &pin, "--explain", key]);
        assert_eq!(out.status.code(), Some(1), "{key}");
        assert!(out.stderr.is_empty());
        let v: Value = serde_json::from_slice(&out.stdout).unwrap();
        assert_eq!(v["matched"], false);
        assert_eq!(v["subject"], key);
        v
    };
    assert_eq!(
        check("group/a/b"),
        json!({
            "schema":"archway.reviews.rating-explanation.v1","receiptSha256":pin,"matched":false,
            "subject":"group/a/b","inventory":{"page":2,"row":2},
            "source":{"page":2,"row":1,"stars":[1,0,0,0,1],"reviews":"2","weightedSum":"6"},
            "candidate":{"page":1,"row":2,"stars":[0,1,0,1,0],"reviews":"2","weightedSum":"6"},
            "reason":"rating_delta","byStar":[-1,1,0,1,-1]
        })
    );
    let same = check("product/a/b");
    assert_eq!(same["reason"], "equal");
    assert_eq!(same["source"]["reviews"], "45035996273704955");
    assert_eq!(same["candidate"]["weightedSum"], "135107988821114865");
    assert_eq!(same["byStar"], json!([0, 0, 0, 0, 0]));
    let absent = check("group/absent");
    assert_eq!(absent["reason"], "missing_from_both");
    assert!(
        absent["source"].is_null() && absent["candidate"].is_null() && absent["byStar"].is_null()
    );
    let only = check("store/only");
    assert_eq!(only["reason"], "missing_in_candidate");
    assert_eq!(only["source"]["reviews"], "0");
    assert!(only["candidate"].is_null());
    let extra = check("store/extra");
    assert_eq!(extra["reason"], "only_in_candidate");
    assert!(extra["inventory"].is_null() && extra["source"].is_null());
    let batch = |keys: &str| run(&["--receipt", "receipt", &pin, "--explain-batch", keys]);
    let keys = [
        "group/absent",
        "product/a/b",
        "store/extra",
        "group/a/b",
        "store/only",
    ];
    let out = batch(&keys.join(","));
    assert_eq!(out.status.code(), Some(1));
    assert!(out.stderr.is_empty());
    assert_eq!(
        serde_json::from_slice::<Value>(&out.stdout).unwrap(),
        json!(keys.map(check))
    );
    let reject = |args: &[&str]| {
        let out = run(args);
        assert_eq!(out.status.code(), Some(2));
        assert!(out.stdout.is_empty());
        assert!(!String::from_utf8(out.stderr).unwrap().contains("a/b"));
    };
    reject(&["--explain", "group/a/b"]);
    reject(&["--receipt", "receipt", &pin, "--explain", "group/wrong"]);
    reject(&[
        "--receipt",
        "receipt",
        &pin,
        "--summary",
        "--explain",
        "product/a/b",
    ]);
    let batch_keys = "group/a/b,product/a/b";
    reject(&["--explain-batch", batch_keys]);
    reject(&[
        "--receipt",
        "receipt",
        &pin,
        "--summary",
        "--explain-batch",
        batch_keys,
    ]);
    for keys in [
        "",
        "product/a/b",
        "product/a/b,",
        "product/a/b,product/a/b",
        "product/a/b,store/unknown",
    ] {
        reject(&["--receipt", "receipt", &pin, "--explain-batch", keys]);
    }
    let args = ["--receipt", "receipt", &pin, "--explain", "product/a/b"];
    let changed = write("extra", json!([product]));
    reject(&args);
    reject(&["--receipt", "receipt", &pin, "--explain-batch", batch_keys]);
    receipt["candidate"][1] = json!(changed);
    let pinned_duplicate = write("receipt", receipt);
    reject(&[
        "--receipt",
        "receipt",
        &pinned_duplicate,
        "--explain-batch",
        batch_keys,
    ]);
    reject(&[
        "--receipt",
        "receipt",
        &pinned_duplicate,
        "--explain",
        "product/a/b",
    ]);
}

#[test]
fn accepts_sixty_four_distinct_subjects_and_rejects_one_more_without_output() {
    let dir = std::env::temp_dir().join(format!("reviews-explain-batch-{}", std::process::id()));
    fs::create_dir(&dir).unwrap();
    let _fixture = Fixture(dir.clone());
    let write = |name: &str, value: Value| {
        let bytes = serde_json::to_vec(&value).unwrap();
        fs::write(dir.join(name), &bytes).unwrap();
        hex::encode(Sha256::digest(&bytes))
    };
    let rows: Vec<_> = (0..65)
        .map(|id| json!({"scope":"product","id":id.to_string(),"stars":[0,1,0,0,0]}))
        .collect();
    let inventory: Vec<_> = (0..65)
        .map(|id| json!({"scope":"product","id":id.to_string()}))
        .collect();
    let ratings = write("source", json!(rows));
    let catalog = write("catalog", json!(inventory));
    let run = |count, pin: &str| {
        let keys: Vec<_> = (0..count).rev().map(|id| format!("product/{id}")).collect();
        Command::new(env!("CARGO_BIN_EXE_reviews-ratings"))
            .current_dir(&dir)
            .args([
                "source",
                "source",
                "--inventory",
                "catalog",
                "--receipt",
                "receipt",
                pin,
                "--explain-batch",
                &keys.join(","),
            ])
            .output()
            .unwrap()
    };
    let mut last_pin = None;
    for host in ["shopify", "commerce"] {
        for vendor in ["yotpo", "judgeme", "okendo"] {
            let pin = write(
                "receipt",
                json!({
                    "schema":"archway.reviews.rating-files.v2","vendor":vendor,"host":host,
                    "account":"other-account","store":"other-store",
                    "tenantId":"019b65a7-a1d9-74a1-b33d-aa81f04e4200",
                    "lifecycleGeneration":"1","cutoffUnixMs":123456789,
                    "inventory":[catalog],"source":[ratings],"candidate":[ratings]
                }),
            );
            if let Some(previous) = last_pin.as_deref() {
                let stale = run(64, previous);
                assert_eq!(stale.status.code(), Some(2));
                assert!(stale.stdout.is_empty());
            }
            let ok = run(64, &pin);
            assert_eq!(ok.status.code(), Some(0));
            assert!(ok.stderr.is_empty());
            let results: Vec<Value> = serde_json::from_slice(&ok.stdout).unwrap();
            assert_eq!(results.len(), 64);
            for (i, r) in results.iter().enumerate() {
                assert_eq!(r["subject"], format!("product/{}", 63 - i));
                assert_eq!(r["reason"], "equal");
                assert_eq!(r["matched"], true);
                assert_eq!(r["inventory"]["row"], 64 - i);
                assert_eq!(r["receiptSha256"], pin);
            }
            last_pin = Some(pin);
        }
    }
    let too_many = run(65, last_pin.as_deref().unwrap());
    assert_eq!(too_many.status.code(), Some(2));
    assert!(too_many.stdout.is_empty());
    assert!(
        !String::from_utf8(too_many.stderr)
            .unwrap()
            .contains("product/")
    );
}
