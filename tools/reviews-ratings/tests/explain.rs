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
    let args = ["--receipt", "receipt", &pin, "--explain", "product/a/b"];
    let changed = write("extra", json!([product]));
    reject(&args);
    receipt["candidate"][1] = json!(changed);
    let pinned_duplicate = write("receipt", receipt);
    reject(&[
        "--receipt",
        "receipt",
        &pinned_duplicate,
        "--explain",
        "product/a/b",
    ]);
}
