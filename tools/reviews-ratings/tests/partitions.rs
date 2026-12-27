use serde_json::{Value, json};
use std::fs;
use std::process::Command;

// Same raw ID in three scopes. Each source, candidate and inventory can contain
// any nonempty subset. Store ratings move between buckets without changing the mean.
const SCOPES: [&str; 3] = ["group", "product", "store"];

fn pages(mask: u8, side: &str) -> Vec<String> {
    SCOPES
        .iter()
        .enumerate()
        .rev()
        .filter(|(i, _)| mask & (1 << i) != 0)
        .map(|(_, scope)| format!("{side}-{scope}"))
        .collect()
}

fn expected(source: u8, candidate: u8, inventory: u8) -> Value {
    let mut missing = Vec::new();
    let mut unexpected = Vec::new();
    let mut differences = Vec::new();
    for (index, scope) in SCOPES.iter().enumerate() {
        let subject = format!("{scope}/42");
        let bit = 1 << index;
        let observed = (source | candidate) & bit != 0;
        if observed && inventory & bit == 0 {
            unexpected.push(subject.clone());
        }
        if !observed && inventory & bit != 0 {
            missing.push(subject.clone());
        }
        let (reason, delta) = match (source & bit != 0, candidate & bit != 0) {
            (true, false) => ("missing_in_candidate", Value::Null),
            (false, true) => ("only_in_candidate", Value::Null),
            (true, true) if *scope == "store" => ("rating_delta", json!([1, -2, 2, -2, 1])),
            _ => continue,
        };
        differences.push(json!({"subject": subject, "reason": reason, "byStar": delta}));
    }
    json!({
        "matched": differences.is_empty() && missing.is_empty() && unexpected.is_empty(),
        "subjects": (source | candidate).count_ones(),
        "differences": differences,
        "inventory": {
            "subjects": inventory.count_ones(),
            "missingFromBoth": missing,
            "unexpected": unexpected
        }
    })
}

#[test]
fn checks_all_343_scope_partitions_through_the_cli() {
    let dir = std::env::temp_dir().join(format!("ratings-partitions-{}", std::process::id()));
    fs::create_dir(&dir).unwrap();
    for scope in SCOPES {
        let mut row = json!({"scope":scope, "id":"42"});
        for side in ["inventory", "source", "candidate"] {
            if side != "inventory" {
                row["stars"] = if side == "candidate" && scope == "store" {
                    json!([1, 0, 2, 0, 1])
                } else {
                    json!([0, 2, 0, 2, 0])
                };
            }
            fs::write(
                dir.join(format!("{side}-{scope}")),
                json!([row]).to_string(),
            )
            .unwrap();
        }
    }

    for s in 1..=7 {
        for c in 1..=7 {
            for i in 1..=7 {
                let source = pages(s, "source");
                let mut candidate = pages(c, "candidate");
                candidate.reverse();
                let inventory = pages(i, "inventory");
                let mut command = Command::new(env!("CARGO_BIN_EXE_reviews-ratings"));
                command
                    .current_dir(&dir)
                    .arg(&source[0])
                    .arg(&candidate[0])
                    .arg("--inventory")
                    .arg(&inventory[0]);
                for (flag, paths) in [
                    ("--source-part", source),
                    ("--candidate-part", candidate),
                    ("--inventory-part", inventory),
                ] {
                    for path in &paths[1..] {
                        command.arg(flag).arg(path);
                    }
                }
                let result = command.output().unwrap();
                let report = expected(s, c, i);
                let status = i32::from(!report["matched"].as_bool().unwrap());
                assert_eq!(result.status.code(), Some(status), "{command:?}");
                assert!(result.stderr.is_empty(), "{command:?}");
                assert_eq!(
                    serde_json::from_slice::<Value>(&result.stdout).unwrap(),
                    report,
                    "{command:?}"
                );
            }
        }
    }
    fs::remove_dir_all(dir).unwrap();
}
