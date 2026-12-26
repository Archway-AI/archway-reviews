mod receipt;

use receipt::Receipt;
use serde::de::{Error, SeqAccess, Visitor};
use serde::{Deserializer, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::fmt;
use std::fs::File;
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::process::ExitCode;

type Stars = [i64; 5];
type Snapshot = HashMap<String, Stars>;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Difference {
    subject: String,
    reason: &'static str,
    by_star: Option<Stars>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Inventory {
    subjects: usize,
    missing_from_both: Vec<String>,
    unexpected: Vec<String>,
}

#[derive(Serialize)]
struct Report {
    matched: bool,
    subjects: usize,
    differences: Vec<Difference>,
    #[serde(skip_serializing_if = "Option::is_none")]
    inventory: Option<Inventory>,
    #[serde(rename = "receiptSha256", skip_serializing_if = "Option::is_none")]
    receipt_sha256: Option<String>,
}

fn safe_key(id: &str) -> bool {
    (1..=128).contains(&id.len())
        && id
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"_:./-".contains(&c))
}

fn subject(row: &Value, fields: usize) -> Option<String> {
    let scope = row.get("scope")?.as_str()?;
    let id = row.get("id")?.as_str()?;
    if row.as_object()?.len() != fields
        || !matches!(scope, "product" | "store" | "group")
        || !safe_key(id)
    {
        return None;
    }
    Some(format!("{scope}/{id}"))
}

fn counts(row: &Value) -> Option<Stars> {
    let values: &[Value; 5] = row.get("stars")?.as_array()?.as_slice().try_into().ok()?;
    let mut result = [0; 5];
    for (count, value) in result.iter_mut().zip(values) {
        let number = value.as_f64()?;
        if !(0.0..=9_007_199_254_740_991.0).contains(&number) || number.fract() != 0.0 {
            return None;
        }
        *count = number as i64;
    }
    Some(result)
}

// Parse one row at a time. Keep only the catalog keys and five buckets across files.
struct Rows<F>(F);

impl<'de, F: FnMut(Value) -> Option<bool>> Visitor<'de> for Rows<F> {
    type Value = ();

    fn expecting(&self, out: &mut fmt::Formatter) -> fmt::Result {
        out.write_str("nonempty array of unique subjects")
    }

    fn visit_seq<A: SeqAccess<'de>>(mut self, mut seq: A) -> Result<(), A::Error> {
        let mut empty = true;
        while let Some(row) = seq.next_element()? {
            empty = false;
            if (self.0)(row) != Some(true) {
                return Err(A::Error::custom("invalid subject"));
            }
        }
        if empty {
            return Err(A::Error::custom("empty file"));
        }
        Ok(())
    }
}

fn read_file(path: &Path, remaining: u64, pin: Option<&str>) -> Option<Vec<u8>> {
    if !std::fs::metadata(path).ok()?.is_file() {
        return None;
    }
    let file = File::open(path).ok()?;
    let meta = file.metadata().ok()?;
    if !meta.is_file() || meta.len() > remaining {
        return None;
    }
    let mut bytes = Vec::with_capacity(meta.len() as usize);
    file.take(meta.len() + 1).read_to_end(&mut bytes).ok()?;
    if bytes.len() as u64 != meta.len()
        || pin.is_some_and(|x| format!("{:x}", Sha256::digest(&bytes)) != x)
    {
        return None;
    }
    Some(bytes)
}

fn read_parts(
    paths: &[PathBuf],
    digests: Option<&[String]>,
    mut add: impl FnMut(Value) -> Option<bool>,
) -> Option<()> {
    if paths.is_empty() || paths.len() > 64 || digests.is_some_and(|list| list.len() != paths.len())
    {
        return None;
    }
    let mut remaining = 64 * 1024 * 1024;
    for (index, path) in paths.iter().enumerate() {
        let bytes = read_file(path, remaining, digests.map(|list| list[index].as_str()))?;
        remaining -= bytes.len() as u64;
        let mut input = serde_json::Deserializer::from_slice(&bytes);
        input.deserialize_seq(Rows(&mut add)).ok()?;
        input.end().ok()?;
    }
    Some(())
}

fn snapshot(paths: &[PathBuf], digests: Option<&[String]>) -> Option<Snapshot> {
    let mut subjects = Snapshot::new();
    read_parts(paths, digests, |row| {
        Some(
            subjects.len() < 300_000 && subjects.insert(subject(&row, 3)?, counts(&row)?).is_none(),
        )
    })?;
    Some(subjects)
}

fn inventory(
    path: PathBuf,
    digest: Option<&String>,
    left: &Snapshot,
    right: &Snapshot,
) -> Option<Inventory> {
    let mut expected = HashSet::new();
    read_parts(&[path], digest.map(std::slice::from_ref), |row| {
        Some(expected.len() < 300_000 && expected.insert(subject(&row, 2)?))
    })?;
    let subjects = expected.len();
    let mut unexpected = Vec::new();
    for key in left
        .keys()
        .chain(right.keys().filter(|k| !left.contains_key(*k)))
    {
        if !expected.remove(key) {
            unexpected.push(key.clone());
        }
    }
    let mut missing_from_both: Vec<_> = expected.into_iter().collect();
    missing_from_both.sort_unstable();
    unexpected.sort_unstable();
    Some(Inventory {
        subjects,
        missing_from_both,
        unexpected,
    })
}

fn compare(left: Snapshot, mut right: Snapshot, inventory: Option<Inventory>) -> Report {
    let before = left.len();
    let mut differences = Vec::new();
    for (subject, a) in left {
        match right.remove(&subject) {
            Some(b) if a == b => {}
            Some(b) => differences.push(Difference {
                subject,
                reason: "rating_delta",
                by_star: Some(std::array::from_fn(|i| b[i] - a[i])),
            }),
            None => differences.push(Difference {
                subject,
                reason: "missing_in_candidate",
                by_star: None,
            }),
        }
    }
    let subjects = before + right.len();
    differences.extend(right.into_keys().map(|subject| Difference {
        subject,
        reason: "only_in_candidate",
        by_star: None,
    }));
    differences.sort_unstable_by(|a, b| a.subject.cmp(&b.subject));
    let matched = differences.is_empty()
        && inventory
            .as_ref()
            .is_none_or(|c| c.unexpected.is_empty() && c.missing_from_both.is_empty());
    Report {
        matched,
        subjects,
        differences,
        inventory,
        receipt_sha256: None,
    }
}

fn run() -> Option<bool> {
    let mut args = std::env::args_os().skip(1).peekable();
    let mut source = vec![PathBuf::from(args.next()?)];
    let mut candidate = vec![PathBuf::from(args.next()?)];
    let catalog = match args.next() {
        None => None,
        Some(flag) if flag == "--inventory" => Some(PathBuf::from(args.next()?)),
        _ => return None,
    };
    let mut approval = None;
    let mut pin = None;
    if args.peek().is_some_and(|arg| arg == "--receipt") {
        args.next();
        let path = PathBuf::from(args.next()?);
        let digest = args.next()?.into_string().ok()?;
        approval = Some(Receipt::read(&path, &digest)?);
        pin = Some(digest);
    }
    while let Some(flag) = args.next() {
        let path = PathBuf::from(args.next()?);
        match flag.to_str()? {
            "--source-part" => source.push(path),
            "--candidate-part" => candidate.push(path),
            _ => return None,
        }
    }
    let left = snapshot(&source, approval.as_ref().map(|r| r.source.as_slice()))?;
    let right = snapshot(
        &candidate,
        approval.as_ref().map(|r| r.candidate.as_slice()),
    )?;
    let check = match catalog {
        Some(path) => Some(inventory(
            path,
            approval.as_ref().map(|r| &r.inventory),
            &left,
            &right,
        )?),
        None => None,
    };
    let mut report = compare(left, right, check);
    report.receipt_sha256 = pin;
    // Unix stdout treats a bad descriptor as a successful write. Use a
    // checked duplicate so a read-only destination fails the comparison.
    #[cfg(unix)]
    let output = {
        use std::os::fd::AsFd;
        File::from(io::stdout().as_fd().try_clone_to_owned().ok()?)
    };
    #[cfg(not(unix))]
    let output = io::stdout().lock();
    let mut out = io::BufWriter::new(output);
    serde_json::to_writer_pretty(&mut out, &report).ok()?;
    writeln!(out).ok()?;
    out.flush().ok()?;
    Some(report.matched)
}

fn main() -> ExitCode {
    match run() {
        Some(true) => ExitCode::SUCCESS,
        Some(false) => ExitCode::from(1),
        None => {
            eprintln!(
                "Unable to compare snapshots. Supply source.json candidate.json [--inventory catalog.json [--receipt file sha256] [--source-part file | --candidate-part file]...]. Check file bounds and unique subjects."
            );
            ExitCode::from(2)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn rejects_incomplete_and_unsafe_buckets() {
        for bad in [
            json!([]),
            json!([0, 1, 2, 3]),
            json!([0, 1, 2, 3, 4, 5]),
            json!([0, 1, 2, 3, 1.5]),
            json!([0, 1, 2, 3, -1]),
            json!([0, 1, 2, 3, "4"]),
            json!([0, 1, 2, 3, 9_007_199_254_740_992_i64]),
        ] {
            assert_eq!(counts(&json!({"stars":bad})), None);
        }
        assert_eq!(
            counts(&json!({"stars":[0.0,1.0,2,3,9_007_199_254_740_991_i64]})),
            Some([0, 1, 2, 3, 9_007_199_254_740_991])
        );
    }

    #[test]
    fn validates_catalog_identifiers_and_exact_fields() {
        for id in [
            "".to_owned(),
            "x".repeat(129),
            "a\nb".to_owned(),
            "a,b".to_owned(),
        ] {
            assert_eq!(subject(&json!({"scope":"product","id":id}), 2), None);
        }
        assert_eq!(subject(&json!({"scope":"other","id":"42"}), 2), None);
        assert_eq!(
            subject(&json!({"scope":"store","id":"site","extra":0}), 2),
            None
        );
        assert_eq!(
            subject(&json!({"scope":"group","id":"gid://example/1.x_-"}), 2).as_deref(),
            Some("group/gid://example/1.x_-")
        );
    }

    #[test]
    fn reports_each_bucket_even_when_totals_and_mean_agree() {
        let left = Snapshot::from([
            ("product/one".into(), [0, 2, 0, 2, 0]),
            ("store/site".into(), [0; 5]),
        ]);
        let right = Snapshot::from([
            ("product/one".into(), [1, 0, 2, 0, 1]),
            ("group/one".into(), [0; 5]),
        ]);
        let report = serde_json::to_value(compare(left, right, None)).unwrap();
        assert_eq!(
            report,
            json!({"matched":false,"subjects":3,"differences":[
                {"subject":"group/one","reason":"only_in_candidate","byStar":null},
                {"subject":"product/one","reason":"rating_delta","byStar":[1,-2,2,-2,1]},
                {"subject":"store/site","reason":"missing_in_candidate","byStar":null}
            ]})
        );
    }
}
