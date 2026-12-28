mod support;

use serde_json::{Value, json};
use std::fs;
use support::{Packet, inventory, reject};

const MODE: &[&str] = &["--okendo-aliases"];

fn product(id: &str) -> Value {
    json!({"scope":"product","id":id,"stars":[0,0,0,0,0]})
}

fn pair(digits: &str, plain: [bool; 3], prefixed: [bool; 3]) -> Value {
    let key = |prefix: &str, [source, candidate, inventory]: [bool; 3]| {
        json!({"subject":format!("product/{prefix}{digits}"),"source":source,
               "candidate":candidate,"inventory":inventory})
    };
    json!({"plain":key("", plain),"prefixed":key("shopify-", prefixed)})
}

#[track_caller]
fn check(packet: &Packet, ratings_match: bool, pairs: usize, examples: &[Value]) {
    let read = |flags: &[&str], matched: bool| {
        let result = packet.run(flags);
        assert_eq!(result.status.code(), Some(i32::from(!matched)), "{flags:?}");
        assert!(result.stderr.is_empty());
        serde_json::from_slice::<Value>(&result.stdout).unwrap()
    };
    let summary = read(&["--summary"], ratings_match);
    assert_eq!(summary["receiptSha256"], packet.pin);
    assert_eq!(summary["matched"], ratings_match);
    let matched = ratings_match && pairs == 0;
    assert_eq!(
        read(MODE, matched),
        json!({
            "schema":"archway.reviews.rating-okendo-aliases.v1",
            "matched":matched, "summary":summary, "pairs":pairs, "examples":examples
        })
    );
}

#[test]
fn equal_zero_buckets_still_hold_and_show_only_eight_pairs_by_exact_digit_string() {
    let mut rows = Vec::new();
    for id in [
        "9",
        "21",
        "2",
        "100",
        "10",
        "1",
        "0001",
        "01",
        "0",
        "12345678901234567890",
    ] {
        rows.push(product(id));
        rows.push(product(&format!("shopify-{id}")));
    }
    let expected: Vec<_> = [
        "0",
        "0001",
        "01",
        "1",
        "10",
        "100",
        "12345678901234567890",
        "2",
    ]
    .into_iter()
    .map(|id| pair(id, [true; 3], [true; 3]))
    .collect();
    for (host, size) in [("shopify", 20), ("commerce", 1)] {
        let mut candidate = rows.clone();
        candidate.reverse();
        let mut catalog = inventory(&rows);
        catalog.rotate_left(3);
        let packet = Packet::new(host, host, "okendo", &rows, &candidate, &catalog, size);
        check(&packet, true, 10, &expected);
        rows.reverse();
    }
}

#[test]
fn counts_each_spelling_once_across_sources_and_catalog_only_keys() {
    let source = ["1", "3", "shopify-4", "5"].map(product);
    let candidate = ["shopify-1", "3", "shopify-4", "shopify-5"].map(product);
    let catalog = inventory(&["shopify-2", "4", "shopify-3", "5", "2", "shopify-5"].map(product));
    let packet = Packet::new(
        "split", "commerce", "okendo", &source, &candidate, &catalog, 2,
    );
    let catalog_only = [false, false, true];
    let observed = [true, true, false];
    check(
        &packet,
        false,
        5,
        &[
            pair("1", [true, false, false], [false, true, false]),
            pair("2", catalog_only, catalog_only),
            pair("3", observed, catalog_only),
            pair("4", catalog_only, observed),
            pair("5", [true, false, true], [false, true, true]),
        ],
    );
}

#[test]
fn ignores_other_scopes_and_near_matches_without_masking_star_differences() {
    let mut rows = vec![
        product("1"),
        product("shopify-01"),
        product("Shopify-1"),
        product("shopify-"),
        product("shopify-1a"),
        product("1a"),
        product("shopify-1/2"),
        product("1/2"),
        product("123456789012345678901"),
        product("shopify-123456789012345678901"),
    ];
    for scope in ["store", "group"] {
        for id in ["1", "shopify-1", "01"] {
            rows.push(json!({"scope":scope, "id":id, "stars":[0,0,0,0,0]}));
        }
    }
    let catalog = inventory(&rows);
    let packet = Packet::new("clean", "shopify", "okendo", &rows, &rows, &catalog, 4);
    check(&packet, true, 0, &[]);
    let mut changed = rows.clone();
    changed[0]["stars"][0] = json!(1);
    let packet = Packet::new("changed", "shopify", "okendo", &rows, &changed, &catalog, 4);
    check(&packet, false, 0, &[]);
}

#[test]
fn rejects_unapproved_or_ambiguous_inputs_without_printing_partial_pairs() {
    let rows = ["1", "shopify-1", "private-id"].map(product);
    let catalog = inventory(&rows);
    for vendor in ["judgeme", "yotpo"] {
        let packet = Packet::new("vendor", "commerce", vendor, &rows, &rows, &catalog, 1);
        reject(packet.run(MODE));
    }
    let mut packet = Packet::new("invalid", "shopify", "okendo", &rows, &rows, &catalog, 1);
    reject(packet.invoke(&["--inventory", "inventory"], MODE));
    reject(packet.invoke(&["--receipt", "receipt", &packet.pin], MODE));
    for flags in [
        MODE,
        &["--summary"],
        &["--triage"],
        &["--coverage-below", "1"],
        &["--explain", "product/1"],
        &["--explain-batch", "product/1"],
    ] {
        reject(packet.run(&[flags, MODE].concat()));
        reject(packet.run(&[MODE, flags].concat()));
    }
    let valid_pin = std::mem::replace(&mut packet.pin, "0".repeat(64));
    reject(packet.run(MODE));
    packet.pin = valid_pin;
    packet.parts.swap(0, 1);
    reject(packet.run(MODE));
    packet.parts.swap(0, 1);
    fs::write(
        packet.dir.join("inventory-1"),
        br#"[{"scope":"product","id":"changed"}]"#,
    )
    .unwrap();
    reject(packet.run(MODE));

    let duplicate = [product("1"), product("shopify-1"), product("1")];
    let packet = Packet::new(
        "duplicate",
        "commerce",
        "okendo",
        &rows,
        &duplicate,
        &catalog,
        1,
    );
    reject(packet.run(MODE));
}
