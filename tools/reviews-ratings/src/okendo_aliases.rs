use crate::{Catalog, Observation, Observations, summary};
use serde::Serialize;

const EXAMPLE_LIMIT: usize = 8;

#[derive(Serialize)]
pub struct Report {
    schema: &'static str,
    pub matched: bool,
    summary: summary::Summary,
    pairs: usize,
    examples: Vec<Pair>,
}

#[derive(Serialize)]
struct Pair {
    plain: Presence,
    prefixed: Presence,
}

#[derive(Serialize)]
struct Presence {
    subject: Box<str>,
    source: bool,
    candidate: bool,
    inventory: bool,
}

// Both keys have already been located in the union. A missing observation
// therefore means a catalog-only key, not an observed product with zero stars.
fn presence(subject: &str, observation: Option<&Observation>) -> Presence {
    let (source, candidate, inventory) = match observation {
        Some(Observation::Source { expected, .. }) => (true, false, *expected),
        Some(Observation::Candidate { expected }) => (false, true, *expected),
        Some(Observation::Compared { expected, .. }) => (true, true, *expected),
        None => (false, false, true),
    };
    Presence {
        subject: subject.into(),
        source,
        candidate,
        inventory,
    }
}

pub fn compare(rows: Observations, catalog: Catalog, pin: String) -> Report {
    let mut pairs = 0;
    let mut examples: Vec<Pair> = Vec::with_capacity(EXAMPLE_LIMIT);
    let mut plain = String::from("product/");
    // The two collections are disjoint. Visit each possible legacy spelling
    // once, reusing the existing lookup and sorted catalog-only keys.
    for prefixed in rows.keys().chain(&catalog.missing_from_both) {
        let Some(digits) = prefixed.strip_prefix("product/shopify-") else {
            continue;
        };
        // Match csv-vendors.ts without treating product IDs as numbers.
        if !(1..=20).contains(&digits.len()) || !digits.bytes().all(|b| b.is_ascii_digit()) {
            continue;
        }
        plain.truncate("product/".len());
        plain.push_str(digits);
        let observed = rows.get(plain.as_str());
        if observed.is_none()
            && catalog
                .missing_from_both
                .binary_search_by(|key| key.as_ref().cmp(plain.as_str()))
                .is_err()
        {
            continue;
        }
        pairs += 1;
        let index = examples.partition_point(|pair| pair.plain.subject.as_ref() < plain.as_str());
        if index == EXAMPLE_LIMIT {
            continue;
        }
        if examples.len() == EXAMPLE_LIMIT {
            examples.pop();
        }
        examples.insert(
            index,
            Pair {
                plain: presence(&plain, observed),
                prefixed: presence(prefixed, rows.get(prefixed)),
            },
        );
    }
    let summary = summary::summarize(rows, catalog, pin);
    Report {
        schema: "archway.reviews.rating-okendo-aliases.v1",
        matched: summary.matched && pairs == 0,
        summary,
        pairs,
        examples,
    }
}
