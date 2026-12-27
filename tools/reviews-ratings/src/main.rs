mod integer;
mod receipt;
mod row;
mod summary;

use receipt::Receipt;
use row::Row;
use serde::de::{Error, SeqAccess, Visitor};
use serde::{Deserializer, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, hash_map::Entry};
use std::fmt;
use std::fs::File;
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::process::ExitCode;

type Stars = [i64; 5];
type Observations = HashMap<String, Observation>;

// Store the inventory flag next to the variant tag. An outer struct adds a
// word of padding to every subject, even when no inventory was requested.
enum Observation {
    Source { counts: Stars, expected: bool },
    Candidate { expected: bool },
    Compared { delta: Stars, expected: bool },
}

impl Observation {
    fn source(counts: Stars) -> Self {
        Self::Source {
            counts,
            expected: false,
        }
    }

    fn expected(&mut self) -> &mut bool {
        match self {
            Self::Source { expected, .. }
            | Self::Candidate { expected }
            | Self::Compared { expected, .. } => expected,
        }
    }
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

// Parse one row at a time. Keep only the catalog keys and five buckets across files.
struct Rows<F>(F);

impl<'de, F: FnMut(Row) -> Option<bool>> Visitor<'de> for Rows<F> {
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
    mut add: impl FnMut(Row) -> Option<bool>,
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
            entry.insert(Observation::Candidate { expected: false });
        }
        Entry::Occupied(mut entry) => {
            let Observation::Source {
                counts: original, ..
            } = entry.get()
            else {
                return None;
            };
            let delta = std::array::from_fn(|i| counts[i] - original[i]);
            entry.insert(Observation::Compared {
                delta,
                expected: false,
            });
        }
    }
    Some(())
}

// The observed union is complete before the catalog is opened. Keep only
// inventory-only keys separately, since those are needed in the report.
fn check_inventory(
    rows: &mut Observations,
    paths: &[PathBuf],
    digests: Option<&[String]>,
) -> Option<Inventory> {
    let mut subjects = 0;
    let mut missing_from_both = Vec::new();
    read_parts(paths, digests, |row| {
        subjects += 1;
        if subjects > 300_000 || row.stars.is_some() {
            return None;
        }
        if let Some(subject) = rows.get_mut(&row.key) {
            if std::mem::replace(subject.expected(), true) {
                return None;
            }
        } else {
            missing_from_both.push(row.key);
        }
        Some(true)
    })?;
    missing_from_both.sort_unstable();
    if missing_from_both.windows(2).any(|pair| pair[0] == pair[1]) {
        return None;
    }
    Some(Inventory {
        subjects,
        missing_from_both,
        unexpected: Vec::new(),
    })
}

fn compare(
    rows: Observations,
    mut inventory: Option<Inventory>,
    receipt_sha256: Option<String>,
) -> Report {
    let subjects = rows.len();
    let mut differences = Vec::new();
    for (subject, mut state) in rows {
        if let Some(catalog) = &mut inventory
            && !*state.expected()
        {
            catalog.unexpected.push(subject.clone());
        }
        let (reason, by_star) = match state {
            Observation::Source { .. } => ("missing_in_candidate", None),
            Observation::Candidate { .. } => ("only_in_candidate", None),
            Observation::Compared {
                delta: [0, 0, 0, 0, 0],
                ..
            } => continue,
            Observation::Compared { delta, .. } => ("rating_delta", Some(delta)),
        };
        differences.push(Difference {
            subject,
            reason,
            by_star,
        });
    }
    differences.sort_unstable_by(|a, b| a.subject.cmp(&b.subject));
    if let Some(catalog) = &mut inventory {
        catalog.unexpected.sort_unstable();
    }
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
    let mut catalog = match args.next() {
        None => Vec::new(),
        Some(flag) if flag == "--inventory" => vec![PathBuf::from(args.next()?)],
        _ => return None,
    };
    let mut approval = None;
    let mut pin = None;
    let mut summary_only = false;
    if args.peek().is_some_and(|arg| arg == "--receipt") {
        args.next();
        let path = PathBuf::from(args.next()?);
        let digest = args.next()?.into_string().ok()?;
        approval = Some(Receipt::read(&path, &digest)?);
        pin = Some(digest);
        summary_only = args.next_if(|arg| arg == "--summary").is_some();
    }
    while let Some(flag) = args.next() {
        let path = PathBuf::from(args.next()?);
        match flag.to_str()? {
            "--inventory-part" => catalog.push(path),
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
                        .insert(row.key, Observation::source(row.stars?))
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
                    && observe_candidate(&mut rows, row.key, row.stars?).is_some(),
            )
        },
    )?;
    let inventory = if catalog.is_empty() {
        None
    } else {
        Some(check_inventory(
            &mut rows,
            &catalog,
            approval.as_ref().map(Receipt::inventory),
        )?)
    };
    if summary_only {
        let report = summary::summarize(rows, inventory?, pin?);
        write_report(&report)?;
        Some(report.matched)
    } else {
        let report = compare(rows, inventory, pin);
        write_report(&report)?;
        Some(report.matched)
    }
}

fn write_report(report: &impl Serialize) -> Option<()> {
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
    serde_json::to_writer_pretty(&mut out, report).ok()?;
    writeln!(out).ok()?;
    out.flush().ok()
}

fn main() -> ExitCode {
    match run() {
        Some(true) => ExitCode::SUCCESS,
        Some(false) => ExitCode::from(1),
        None => {
            eprintln!(
                "Unable to compare snapshots. Supply source.json candidate.json [--inventory catalog.json [--receipt file sha256 [--summary]] [--source-part file | --candidate-part file | --inventory-part file]...]. Check file bounds and unique subjects."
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
    fn reports_each_bucket_even_when_totals_and_mean_agree() {
        let mut rows = Observations::from([
            ("product/one".into(), Observation::source([0, 2, 0, 2, 0])),
            ("store/site".into(), Observation::source([0; 5])),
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
