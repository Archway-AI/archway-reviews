use crate::{Catalog, Observation, Observations, Reason, Row, Stars, summary};
use serde::Serialize;

// A lookup keeps at most one row per input stream. Validate every row with
// the ordinary reader, even after finding the requested subject.
pub struct Lookup<'a> {
    subject: Option<&'a str>,
    page: usize,
    hit: Option<Evidence>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Evidence {
    page: usize,
    row: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    stars: Option<Stars>,
    #[serde(skip_serializing_if = "Option::is_none")]
    reviews: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    weighted_sum: Option<String>,
}

impl<'a> Lookup<'a> {
    pub fn new(subject: Option<&'a str>) -> Self {
        Self {
            subject,
            page: 0,
            hit: None,
        }
    }

    pub fn next_page(&mut self) -> impl FnMut(&Row) + '_ {
        self.page += 1;
        let mut index = 0;
        move |row| {
            index += 1;
            if self.subject == Some(row.key.as_ref()) {
                // Five safe integers fit in i64, but the sum and the weighted
                // sum can each exceed the exact integer range of JS consumers.
                self.hit = Some(Evidence {
                    page: self.page,
                    row: index,
                    stars: row.stars,
                    reviews: row.stars.map(|s| s.iter().sum::<i64>().to_string()),
                    weighted_sum: row.stars.map(|s| {
                        (1..=5)
                            .zip(s)
                            .map(|(star, n)| star * n)
                            .sum::<i64>()
                            .to_string()
                    }),
                });
            }
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Explanation<'a> {
    schema: &'static str,
    receipt_sha256: String,
    pub matched: bool,
    subject: &'a str,
    inventory: Option<Evidence>,
    source: Option<Evidence>,
    candidate: Option<Evidence>,
    reason: Reason,
    by_star: Option<Stars>,
}

pub fn explain<'a>(
    rows: Observations,
    catalog: Catalog,
    pin: String,
    source: Lookup<'a>,
    candidate: Lookup<'a>,
    inventory: Lookup<'a>,
) -> Option<Explanation<'a>> {
    let subject = source.subject?;
    let (reason, by_star) = match rows.get(subject) {
        Some(Observation::Compared { delta, .. }) if *delta == [0; 5] => {
            (Reason::Equal, Some(*delta))
        }
        Some(entry) => {
            let difference = entry.difference(subject)?;
            (difference.reason, difference.by_star.copied())
        }
        None if inventory.hit.is_some() => (Reason::MissingFromBoth, None),
        None => return None,
    };
    let comparison = summary::summarize(rows, catalog, pin);
    Some(Explanation {
        schema: "archway.reviews.rating-explanation.v1",
        receipt_sha256: comparison.receipt_sha256,
        matched: comparison.matched,
        subject,
        inventory: inventory.hit,
        source: source.hit,
        candidate: candidate.hit,
        reason,
        by_star,
    })
}
