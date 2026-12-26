mod receipt;

use receipt::Receipt;
use serde::de::{Error, SeqAccess, Visitor};
use serde::{Deserializer, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet, hash_map::Entry};
use std::fmt;
use std::fs::File;
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::process::ExitCode;

type Stars = [i64; 5];
type Observations = HashMap<String, Observation>;

enum Observation {
    Source(Stars),
    Candidate,
    Compared(Stars),
}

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

fn observe_candidate(rows: &mut Observations, key: String, counts: Stars) -> Option<()> {
    match rows.entry(key) {
        Entry::Vacant(entry) => {
            entry.insert(Observation::Candidate);
        }
        Entry::Occupied(mut entry) => {
            let Observation::Source(original) = entry.get() else {
                return None;
            };
            let delta = std::array::from_fn(|i| counts[i] - original[i]);
            entry.insert(Observation::Compared(delta));
        }
    }
    Some(())
}

fn compare(
    rows: Observations,
    mut expected: Option<HashSet<String>>,
    receipt_sha256: Option<String>,
) -> Report {
    let subjects = rows.len();
    let mut differences = Vec::new();
    let mut unexpected = Vec::new();
    let inventory_count = expected.as_ref().map_or(0, HashSet::len);
    for (subject, state) in rows {
        if expected.as_mut().is_some_and(|keys| !keys.remove(&subject)) {
            unexpected.push(subject.clone());
        }
        let (reason, by_star) = match state {
            Observation::Source(_) => ("missing_in_candidate", None),
            Observation::Candidate => ("only_in_candidate", None),
            Observation::Compared([0, 0, 0, 0, 0]) => continue,
            Observation::Compared(delta) => ("rating_delta", Some(delta)),
        };
        differences.push(Difference {
            subject,
            reason,
            by_star,
        });
    }
    differences.sort_unstable_by(|a, b| a.subject.cmp(&b.subject));
    let inventory = expected.map(|missing| {
        let mut missing_from_both: Vec<_> = missing.into_iter().collect();
        missing_from_both.sort_unstable();
        unexpected.sort_unstable();
        Inventory {
            subjects: inventory_count,
            missing_from_both,
            unexpected,
        }
    });
    let matched = differences.is_empty()
        && inventory
            .as_ref()
            .is_none_or(|c| c.unexpected.is_empty() && c.missing_from_both.is_empty());
    Report {
        matched,
        subjects,
        differences,
        inventory,
        receipt_sha256,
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
    let mut rows = Observations::new();
    read_parts(
        &source,
        approval.as_ref().map(|r| r.source.as_slice()),
        |row| {
            Some(
                rows.len() < 300_000
                    && rows
                        .insert(subject(&row, 3)?, Observation::Source(counts(&row)?))
                        .is_none(),
            )
        },
    )?;
    let mut candidates = 0;
    read_parts(
        &candidate,
        approval.as_ref().map(|r| r.candidate.as_slice()),
        |row| {
            candidates += 1;
            Some(
                candidates <= 300_000
                    && observe_candidate(&mut rows, subject(&row, 3)?, counts(&row)?).is_some(),
            )
        },
    )?;
    let inventory = if let Some(path) = catalog {
        let mut keys = HashSet::new();
        read_parts(
            &[path],
            approval
                .as_ref()
                .map(|r| std::slice::from_ref(&r.inventory)),
            |row| Some(keys.len() < 300_000 && keys.insert(subject(&row, 2)?)),
        )?;
        Some(keys)
    } else {
        None
    };
    let report = compare(rows, inventory, pin);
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
        let mut rows = Observations::from([
            ("product/one".into(), Observation::Source([0, 2, 0, 2, 0])),
            ("store/site".into(), Observation::Source([0; 5])),
        ]);
        observe_candidate(&mut rows, "product/one".into(), [1, 0, 2, 0, 1]).unwrap();
        observe_candidate(&mut rows, "group/one".into(), [0; 5]).unwrap();
        assert!(observe_candidate(&mut rows, "group/one".into(), [0; 5]).is_none());
        assert!(observe_candidate(&mut rows, "product/one".into(), [1, 0, 2, 0, 1]).is_none());
        let report = serde_json::to_value(compare(rows, None, None)).unwrap();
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
