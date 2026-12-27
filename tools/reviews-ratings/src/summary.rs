use crate::{Inventory, Observation, Observations};
use serde::Serialize;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Summary {
    schema: &'static str,
    receipt_sha256: String,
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

// Count changed subjects, never net bucket movements. Two subjects can move
// in opposite directions and leave the aggregate distribution unchanged.
pub fn summarize(rows: Observations, catalog: Inventory, pin: String) -> Summary {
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
    for mut state in rows.into_values() {
        if !*state.expected() {
            summary.unexpected += 1;
        }
        match state {
            Observation::Source { .. } => summary.missing_in_candidate += 1,
            Observation::Candidate { .. } => summary.only_in_candidate += 1,
            Observation::Compared { delta, .. } if delta != [0; 5] => {
                summary.rating_delta += 1;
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
