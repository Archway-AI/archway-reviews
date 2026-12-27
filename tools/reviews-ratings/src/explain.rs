use crate::{Catalog, Observation, Observations, Reason, Row, Stars, summary};
use serde::Serialize;

use std::collections::HashMap;

pub struct Subjects<'a> {
    names: Vec<&'a str>,
    positions: HashMap<&'a str, usize>,
}

impl<'a> Subjects<'a> {
    pub fn new(input: Option<&'a str>, batch: bool) -> Option<Self> {
        let names = match input {
            None => Vec::new(),
            Some(name) if !batch => vec![name],
            Some(list) => {
                let names: Vec<_> = list.split(',').take(65).collect();
                if !(2..=64).contains(&names.len()) || names.contains(&"") {
                    return None;
                }
                names
            }
        };
        let mut positions = HashMap::new();
        if batch {
            for (index, name) in names.iter().enumerate() {
                if positions.insert(*name, index).is_some() {
                    return None;
                }
            }
        }
        Some(Self { names, positions })
    }

    fn index(&self, key: &str) -> Option<usize> {
        match self.names.as_slice() {
            [] => None,
            [only] => (*only == key).then_some(0),
            _ => self.positions.get(key).copied(),
        }
    }
}

// Retain at most one row per requested key in each stream. Always validate
// every remaining row and page before releasing any evidence.
pub struct Lookup<'a> {
    subjects: &'a Subjects<'a>,
    page: usize,
    hits: Vec<Option<Evidence>>,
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
    pub fn new(subjects: &'a Subjects<'a>) -> Self {
        Self {
            subjects,
            page: 0,
            hits: subjects.names.iter().map(|_| None).collect(),
        }
    }

    pub fn next_page(&mut self) -> impl FnMut(&Row) + '_ {
        self.page += 1;
        let mut index = 0;
        move |row| {
            index += 1;
            if let Some(position) = self.subjects.index(&row.key) {
                // Five safe integers fit in i64, but the sum and the weighted
                // sum can each exceed the exact integer range of JS consumers.
                self.hits[position] = Some(Evidence {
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
    mut source: Lookup<'a>,
    mut candidate: Lookup<'a>,
    mut inventory: Lookup<'a>,
) -> Option<Vec<Explanation<'a>>> {
    let mut results = Vec::with_capacity(source.hits.len());
    for (index, &subject) in source.subjects.names.iter().enumerate() {
        let (reason, by_star) = match rows.get(subject) {
            Some(Observation::Compared { delta, .. }) if *delta == [0; 5] => {
                (Reason::Equal, Some(*delta))
            }
            Some(entry) => {
                let difference = entry.difference(subject)?;
                (difference.reason, difference.by_star.copied())
            }
            None if inventory.hits[index].is_some() => (Reason::MissingFromBoth, None),
            None => return None,
        };
        results.push((subject, reason, by_star));
    }
    let comparison = summary::summarize(rows, catalog, pin);
    Some(
        results
            .into_iter()
            .enumerate()
            .map(|(index, (subject, reason, by_star))| Explanation {
                schema: "archway.reviews.rating-explanation.v1",
                receipt_sha256: comparison.receipt_sha256.clone(),
                matched: comparison.matched,
                subject,
                inventory: inventory.hits[index].take(),
                source: source.hits[index].take(),
                candidate: candidate.hits[index].take(),
                reason,
                by_star,
            })
            .collect(),
    )
}
