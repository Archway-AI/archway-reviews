mod control;
mod coverage;
mod explain;
mod integer;
mod okendo_aliases;
mod receipt;
mod row;
mod summary;

use explain::Lookup;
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
type Observations = HashMap<Box<str>, Observation>;

// Store the inventory flag next to the variant tag. An outer struct adds a
// word of padding to every subject, even when no inventory was requested.
enum Observation {
    Source {
        counts: Stars,
        expected: bool,
        seen_in_control: bool,
    },
    Candidate {
        expected: bool,
    },
    Compared {
        delta: Stars,
        expected: bool,
    },
}

impl Observation {
    fn source(counts: Stars) -> Self {
        Self::Source {
            counts,
            expected: false,
            seen_in_control: false,
        }
    }

    fn expected(&mut self) -> &mut bool {
        match self {
            Self::Source { expected, .. }
            | Self::Candidate { expected }
            | Self::Compared { expected, .. } => expected,
        }
    }

    fn difference<'a>(&'a self, subject: &'a str) -> Option<Difference<'a>> {
        let (reason, by_star) = match self {
            Observation::Source { .. } => (Reason::MissingInCandidate, None),
            Observation::Candidate { .. } => (Reason::OnlyInCandidate, None),
            Observation::Compared {
                delta: [0, 0, 0, 0, 0],
                ..
            } => return None,
            Observation::Compared { delta, .. } => (Reason::RatingDelta, Some(delta)),
        };
        Some(Difference {
            subject,
            reason,
            by_star,
        })
    }
}

#[derive(Serialize)]
#[serde(rename_all = "snake_case")]
enum Reason {
    Equal,
    MissingFromBoth,
    MissingInCandidate,
    OnlyInCandidate,
    RatingDelta,
}

// The report borrows the subject and buckets until serialization finishes.
// A subject can appear in both the differences and the unexpected inventory.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Difference<'a> {
    subject: &'a str,
    reason: Reason,
    by_star: Option<&'a Stars>,
}

struct Catalog {
    subjects: usize,
    missing_from_both: Vec<Box<str>>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Inventory<'a> {
    subjects: usize,
    missing_from_both: Vec<Box<str>>,
    unexpected: Vec<&'a str>,
}

#[derive(Serialize)]
struct Report<'a> {
    matched: bool,
    subjects: usize,
    differences: Vec<Difference<'a>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    inventory: Option<Inventory<'a>>,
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
        || pin.is_some_and(|x| hex::encode(Sha256::digest(&bytes)) != x)
    {
        return None;
    }
    Some(bytes)
}

struct Pages<'a> {
    paths: &'a [PathBuf],
    digests: Option<&'a [String]>,
}

impl<'a> Pages<'a> {
    fn new(paths: &'a [PathBuf], digests: Option<&'a [String]>) -> Option<Self> {
        if !(1..=64).contains(&paths.len()) {
            return None;
        }
        if digests.is_some_and(|pins| {
            pins.len() != paths.len()
                || pins.iter().any(|pin| {
                    pin.len() != 64 || !pin.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
                })
        }) {
            return None;
        }
        Some(Self { paths, digests })
    }

    fn read(self, mut consume: impl FnMut(&[u8]) -> Option<()>) -> Option<()> {
        let mut remaining = 64 * 1024 * 1024;
        for (index, path) in self.paths.iter().enumerate() {
            let pin = self.digests.map(|pins| pins[index].as_str());
            let bytes = read_file(path, remaining, pin)?;
            remaining -= bytes.len() as u64;
            consume(&bytes)?;
        }
        Some(())
    }
}

fn read_rows(
    bytes: &[u8],
    lookup: &mut Lookup,
    mut add: impl FnMut(Row) -> Option<bool>,
) -> Option<()> {
    let mut input = serde_json::Deserializer::from_slice(bytes);
    let mut capture = lookup.next_page();
    input
        .deserialize_seq(Rows(|row| {
            capture(&row);
            add(row)
        }))
        .ok()?;
    input.end().ok()
}

fn read_parts(
    pages: Pages<'_>,
    lookup: &mut Lookup,
    mut add: impl FnMut(Row) -> Option<bool>,
) -> Option<()> {
    pages.read(|bytes| read_rows(bytes, lookup, &mut add))
}

const MAX_SUBJECTS: usize = 300_000;

fn read_source_page(bytes: &[u8], rows: &mut Observations, lookup: &mut Lookup) -> Option<()> {
    // A valid source row is one flat object. Its field names, scope and ID
    // cannot contain a literal '{'. Use this only as a capacity hint and
    // ignore implausibly dense input. The parser still checks every row.
    const MIN_ROW_BYTES: usize = br#"{"scope":"store","id":"1","stars":[0,0,0,0,0]}"#.len();
    let max_rows = bytes.len() / MIN_ROW_BYTES;
    if max_rows > rows.capacity() - rows.len() {
        let count = bytes.iter().filter(|&&b| b == b'{').count();
        if count <= MAX_SUBJECTS - rows.len() && count <= max_rows {
            rows.reserve(count);
        }
    }
    read_rows(bytes, lookup, |row| {
        Some(
            rows.len() < MAX_SUBJECTS
                && rows
                    .insert(row.key, Observation::source(row.stars?))
                    .is_none(),
        )
    })
}

fn observe_candidate(rows: &mut Observations, key: Box<str>, counts: Stars) -> Option<()> {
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
    lookup: &mut Lookup,
    pages: Pages<'_>,
) -> Option<Catalog> {
    let mut subjects = 0;
    let mut missing_from_both = Vec::new();
    read_parts(pages, lookup, |row| {
        subjects += 1;
        if subjects > MAX_SUBJECTS || row.stars.is_some() {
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
    Some(Catalog {
        subjects,
        missing_from_both,
    })
}

fn compare<'a>(
    rows: &'a mut Observations,
    catalog: Option<Catalog>,
    receipt_sha256: Option<String>,
) -> Report<'a> {
    let subjects = rows.len();
    let mut inventory = catalog.map(|catalog| Inventory {
        subjects: catalog.subjects,
        missing_from_both: catalog.missing_from_both,
        unexpected: Vec::new(),
    });
    let mut differences = Vec::new();
    for (subject, state) in rows {
        if let Some(catalog) = &mut inventory
            && !*state.expected()
        {
            catalog.unexpected.push(subject);
        }
        if let Some(change) = state.difference(subject) {
            differences.push(change);
        }
    }
    differences.sort_unstable_by(|a, b| a.subject.cmp(b.subject));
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

enum Output {
    Full,
    Summary,
    Triage,
    OkendoAliases,
    Coverage(coverage::Coverage),
    Control {
        paths: Vec<PathBuf>,
        digests: Vec<String>,
        pin: String,
    },
    Explain {
        keys: String,
        batch: bool,
    },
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
    let mut output = Output::Full;
    if args.peek().is_some_and(|arg| arg == "--receipt") {
        args.next();
        let path = PathBuf::from(args.next()?);
        let digest = args.next()?.into_string().ok()?;
        approval = Some(Receipt::read(&path, &digest)?);
        pin = Some(digest);
        output = if args.next_if(|arg| arg == "--summary").is_some() {
            Output::Summary
        } else if args.next_if(|arg| arg == "--triage").is_some() {
            Output::Triage
        } else if args.next_if(|arg| arg == "--okendo-aliases").is_some() {
            if !approval.as_ref()?.is_okendo() {
                return None;
            }
            Output::OkendoAliases
        } else if args.next_if(|arg| arg == "--coverage-below").is_some() {
            Output::Coverage(coverage::Coverage::new(args.next()?.to_str()?)?)
        } else if args.next_if(|arg| arg == "--control").is_some() {
            let first = PathBuf::from(args.next()?);
            let path = PathBuf::from(args.next()?);
            let digest = args.next()?.into_string().ok()?;
            let control = Receipt::read(&path, &digest)?;
            if !control.controls(approval.as_ref()?) {
                return None;
            }
            Output::Control {
                paths: vec![first],
                digests: control.source,
                pin: digest,
            }
        } else if let Some(flag) =
            args.next_if(|arg| arg == "--explain" || arg == "--explain-batch")
        {
            Output::Explain {
                keys: args.next()?.into_string().ok()?,
                batch: flag == "--explain-batch",
            }
        } else {
            Output::Full
        };
    }
    while let Some(flag) = args.next() {
        let path = PathBuf::from(args.next()?);
        match flag.to_str()? {
            "--inventory-part" => catalog.push(path),
            "--source-part" => source.push(path),
            "--candidate-part" => candidate.push(path),
            "--control-part" => {
                let Output::Control { paths, .. } = &mut output else {
                    return None;
                };
                paths.push(path);
            }
            _ => return None,
        }
    }
    // Check every stream before opening even the first source page.
    let approval = approval.as_ref();
    let source = Pages::new(&source, approval.map(|r| r.source.as_slice()))?;
    let candidate = Pages::new(&candidate, approval.map(|r| r.candidate.as_slice()))?;
    let catalog = if catalog.is_empty() {
        None
    } else {
        Some(Pages::new(&catalog, approval.map(Receipt::inventory))?)
    };
    let mut control_pages = None;
    let (keys, batch, mut coverage) = match output {
        Output::Explain { ref keys, batch } => (Some(keys.as_str()), batch, None),
        Output::Coverage(ref mut counts) => (None, false, Some(counts)),
        Output::Control {
            ref paths,
            ref digests,
            ref pin,
        } => {
            control_pages = Some((Pages::new(paths, Some(digests))?, pin));
            (None, false, None)
        }
        _ => (None, false, None),
    };
    let subjects = explain::Subjects::new(keys, batch)?;
    let mut left = Lookup::new(&subjects);
    let mut right = Lookup::new(&subjects);
    let mut expected = Lookup::new(&subjects);
    let mut rows = Observations::new();
    source.read(|bytes| read_source_page(bytes, &mut rows, &mut left))?;
    // Candidate rows replace source counts with deltas. Check controls first.
    let control = match control_pages {
        Some((pages, digest)) => Some(control::Check::read(
            &mut rows,
            pages,
            &mut Lookup::new(&subjects),
            digest,
        )?),
        None => None,
    };
    let mut candidates = 0;
    read_parts(candidate, &mut right, |row| {
        candidates += 1;
        if candidates > MAX_SUBJECTS {
            return None;
        }
        let stars = row.stars?;
        if let Some(counts) = &mut coverage {
            counts.observe(&row.key, stars);
        }
        Some(observe_candidate(&mut rows, row.key, stars).is_some())
    })?;
    let inventory = match catalog {
        Some(pages) => Some(check_inventory(&mut rows, &mut expected, pages)?),
        None => None,
    };
    match output {
        Output::Explain { batch, .. } => {
            let report = explain::explain(rows, inventory?, pin?, left, right, expected)?;
            let first = report.first()?;
            if batch {
                write_report(&report)?;
            } else {
                write_report(first)?;
            }
            Some(first.matched)
        }
        Output::Summary => {
            let report = summary::summarize(rows, inventory?, pin?);
            write_report(&report)?;
            Some(report.matched)
        }
        Output::Triage => {
            let report = summary::triage(rows, inventory?, pin?);
            write_report(&report)?;
            Some(report.summary.matched)
        }
        Output::OkendoAliases => {
            let report = okendo_aliases::compare(rows, inventory?, pin?);
            write_report(&report)?;
            Some(report.matched)
        }
        Output::Coverage(counts) => {
            let report = counts.finish(rows, inventory?, pin?);
            write_report(&report)?;
            Some(report.summary.matched)
        }
        Output::Control { .. } => {
            let report = control?.finish(summary::summarize(rows, inventory?, pin?));
            write_report(&report)?;
            Some(report.matched)
        }
        Output::Full => {
            let report = compare(&mut rows, inventory, pin);
            write_report(&report)?;
            Some(report.matched)
        }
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
                "Unable to compare snapshots. Supply source.json candidate.json [--inventory catalog.json [--receipt file sha256] [--source-part file | --candidate-part file | --inventory-part file]...]. Check file bounds and unique subjects."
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
    fn checks_page_limits_and_each_receipt_pin_without_reading_the_exports() {
        let paths = vec![PathBuf::from("unopened"); 65];
        let mut pins = vec!["a".repeat(64); 64];
        assert!(Pages::new(&[], None).is_none());
        assert!(Pages::new(&paths[..64], None).is_some());
        assert!(Pages::new(&paths, None).is_none());
        assert!(Pages::new(&paths[..64], Some(&pins)).is_some());
        assert!(Pages::new(&paths[..63], Some(&pins)).is_none());
        assert!(Pages::new(&paths[..64], Some(&pins[..63])).is_none());
        for malformed in ["a".repeat(63), "A".repeat(64), "z".repeat(64)] {
            pins[63] = malformed;
            assert!(Pages::new(&paths[..64], Some(&pins)).is_none());
        }
    }

    #[test]
    fn dense_report_keeps_sorted_subjects_with_their_own_deltas() {
        let mut rows = Observations::new();
        for i in (1..=257).rev() {
            let key = format!("product/{i:0128}").into_boxed_str();
            rows.insert(key.clone(), Observation::source([i, 0, 0, 0, 0]));
            observe_candidate(&mut rows, key, [0, 0, 0, 0, i]).unwrap();
        }
        let catalog = Catalog {
            subjects: 1,
            missing_from_both: vec!["store/site".into()],
        };
        let report = compare(&mut rows, Some(catalog), None);
        let unexpected = &report.inventory.as_ref().unwrap().unexpected;
        assert!(!report.matched);
        assert_eq!(report.differences.len(), 257);
        assert_eq!(unexpected.len(), 257);
        for (i, (change, subject)) in (1..).zip(report.differences.iter().zip(unexpected)) {
            assert_eq!(change.subject, format!("product/{i:0128}"));
            assert!(std::ptr::eq(change.subject, *subject));
            assert_eq!(change.by_star, Some(&[-i, 0, 0, 0, i]));
        }
    }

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
        let report = serde_json::to_value(compare(&mut rows, None, None)).unwrap();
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
