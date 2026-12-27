use serde_json::{Value, json};
use std::fs;
use std::process::Command;

#[test]
fn checks_uneven_source_pages_and_decoded_keys_before_reporting() {
    let dir = std::env::temp_dir().join(format!("ratings-source-pages-{}", std::process::id()));
    fs::create_dir(&dir).unwrap();
    let first = r#"[{"scope":"store","id":"1","stars":[0,0,0,0,0]}]"#;
    fs::write(dir.join("first"), first).unwrap();
    let mut rows = vec![json!({"scope":"store","id":"1","stars":[0,0,0,0,0]})];
    for id in 0..128 {
        rows.push(json!({"scope":"group","id":id.to_string(),"stars":[1,2,3,4,5]}));
    }
    let inventory: Vec<_> = rows
        .iter()
        .map(|r| json!({"scope":r["scope"],"id":r["id"]}))
        .collect();
    fs::write(dir.join("catalog"), serde_json::to_vec(&inventory).unwrap()).unwrap();
    fs::write(dir.join("candidate"), serde_json::to_vec(&rows).unwrap()).unwrap();
    let page = serde_json::to_string(&rows[1..]).unwrap();
    let run = |text: &str| {
        fs::write(dir.join("page"), text).unwrap();
        Command::new(env!("CARGO_BIN_EXE_reviews-ratings"))
            .current_dir(&dir)
            .args([
                "first",
                "candidate",
                "--inventory",
                "catalog",
                "--source-part",
                "page",
            ])
            .output()
            .unwrap()
    };
    let result = run(&page);
    assert!(result.status.success());
    let report: Value = serde_json::from_slice(&result.stdout).unwrap();
    assert_eq!(report["subjects"], 129);
    assert_eq!(report["matched"], true);
    let duplicate = r#"{"scope":"store","id":"\u0031","stars":[0,0,0,0,0]}"#;
    for invalid in [
        format!("{},{}]", &page[..page.len() - 1], duplicate),
        format!("{page}[]"),
        "{".repeat(300_001),
    ] {
        let result = run(&invalid);
        assert_eq!(result.status.code(), Some(2));
        assert!(result.stdout.is_empty());
    }
    fs::remove_dir_all(dir).unwrap();
}
