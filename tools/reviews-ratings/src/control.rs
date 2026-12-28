use crate::{Lookup, MAX_SUBJECTS, Observation, Observations, Pages, read_parts, summary::Summary};
use serde::Serialize;
use std::collections::HashSet;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Report {
    schema: &'static str,
    pub matched: bool,
    independence_verified: bool,
    summary: Summary,
    control: Check,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Check {
    receipt_sha256: String,
    matches_source: bool,
    subjects: usize,
    missing_from_control: usize,
    only_in_control: usize,
    rating_delta: usize,
    changed_subjects_by_star: [usize; 5],
}

impl Check {
    pub fn read(
        rows: &mut Observations,
        pages: Pages<'_>,
        lookup: &mut Lookup,
        digest: &str,
    ) -> Option<Self> {
        let mut subjects = 0;
        let mut missing_from_control = rows.len();
        let mut rating_delta = 0;
        let mut changed_subjects_by_star = [0; 5];
        // Only unmatched controls need separate duplicate tracking. Never
        // insert them into the source/candidate union or its inventory.
        let mut extras = HashSet::new();
        read_parts(pages, lookup, |row| {
            subjects += 1;
            if subjects > MAX_SUBJECTS {
                return None;
            }
            let stars = row.stars?;
            let Some(observation) = rows.get_mut(&row.key) else {
                return Some(extras.insert(row.key));
            };
            let Observation::Source {
                counts,
                seen_in_control,
                ..
            } = observation
            else {
                return None;
            };
            if std::mem::replace(seen_in_control, true) {
                return None;
            }
            missing_from_control -= 1;
            if stars != *counts {
                rating_delta += 1;
                for (i, changed) in changed_subjects_by_star.iter_mut().enumerate() {
                    *changed += usize::from(stars[i] != counts[i]);
                }
            }
            Some(true)
        })?;
        Some(Self {
            receipt_sha256: digest.to_owned(),
            matches_source: missing_from_control == 0 && extras.is_empty() && rating_delta == 0,
            subjects,
            missing_from_control,
            only_in_control: extras.len(),
            rating_delta,
            changed_subjects_by_star,
        })
    }

    pub fn finish(self, summary: Summary) -> Report {
        Report {
            schema: "archway.reviews.rating-control.v1",
            matched: summary.matched && self.matches_source,
            independence_verified: false,
            summary,
            control: self,
        }
    }
}
