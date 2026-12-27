use crate::{Catalog, Observation, Observations};
use serde::Serialize;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Summary {
    schema: &'static str,
    pub receipt_sha256: String,
    pub matched: bool,
    subjects: usize,
    inventory_subjects: usize,
    missing_from_both: usize,
    unexpected: usize,
    missing_in_candidate: usize,
    only_in_candidate: usize,
    rating_delta: usize,
    changed_subjects_by_star: [usize; 5],
}

const EXAMPLE_LIMIT: usize = 8;

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct Examples {
    missing_from_both: Vec<Box<str>>,
    unexpected: Vec<Box<str>>,
    missing_in_candidate: Vec<Box<str>>,
    only_in_candidate: Vec<Box<str>>,
    rating_delta: Vec<Box<str>>,
}

#[derive(Serialize)]
pub struct Triage {
    schema: &'static str,
    pub summary: Summary,
    examples: Examples,
}

// Keep a sorted prefix independent of hash iteration, page order and rating.
// Clone only keys that enter the prefix. A key can occur in two categories.
fn include(keys: &mut Vec<Box<str>>, key: &str) {
    if keys.len() == EXAMPLE_LIMIT {
        if key >= &*keys[EXAMPLE_LIMIT - 1] {
            return;
        }
        keys.pop();
    }
    let index = keys.partition_point(|old| &**old < key);
    keys.insert(index, key.into());
}

pub fn triage(rows: Observations, catalog: Catalog, pin: String) -> Triage {
    let mut examples = Examples::default();
    let summary = count(rows, catalog, pin, Some(&mut examples));
    Triage {
        schema: "archway.reviews.rating-triage.v1",
        summary,
        examples,
    }
}

pub fn summarize(rows: Observations, catalog: Catalog, pin: String) -> Summary {
    count(rows, catalog, pin, None)
}

// Count changed subjects, never net bucket movements. Two subjects can move
// in opposite directions and leave the aggregate distribution unchanged.
fn count(
    rows: Observations,
    catalog: Catalog,
    pin: String,
    mut examples: Option<&mut Examples>,
) -> Summary {
    let mut summary = Summary {
        schema: "archway.reviews.rating-summary.v1",
        receipt_sha256: pin,
        matched: false,
        subjects: rows.len(),
        inventory_subjects: catalog.subjects,
        missing_from_both: catalog.missing_from_both.len(),
        unexpected: 0,
        missing_in_candidate: 0,
        only_in_candidate: 0,
        rating_delta: 0,
        changed_subjects_by_star: [0; 5],
    };
    if let Some(out) = &mut examples {
        // Inventory validation already sorted and checked the entire list.
        out.missing_from_both = catalog
            .missing_from_both
            .into_iter()
            .take(EXAMPLE_LIMIT)
            .collect();
    }
    for (subject, mut state) in rows {
        if !*state.expected() {
            summary.unexpected += 1;
            if let Some(out) = &mut examples {
                include(&mut out.unexpected, &subject);
            }
        }
        match state {
            Observation::Source { .. } => {
                summary.missing_in_candidate += 1;
                if let Some(out) = &mut examples {
                    include(&mut out.missing_in_candidate, &subject);
                }
            }
            Observation::Candidate { .. } => {
                summary.only_in_candidate += 1;
                if let Some(out) = &mut examples {
                    include(&mut out.only_in_candidate, &subject);
                }
            }
            Observation::Compared { delta, .. } if delta != [0; 5] => {
                summary.rating_delta += 1;
                if let Some(out) = &mut examples {
                    include(&mut out.rating_delta, &subject);
                }
                for (count, change) in summary.changed_subjects_by_star.iter_mut().zip(delta) {
                    *count += usize::from(change != 0);
                }
            }
            Observation::Compared { .. } => {}
        }
    }
    summary.matched = summary.missing_from_both == 0
        && summary.unexpected == 0
        && summary.missing_in_candidate == 0
        && summary.only_in_candidate == 0
        && summary.rating_delta == 0;
    summary
}
