use crate::{Catalog, Observations, Stars, integer::Count, summary};
use serde::Serialize;

const EXAMPLE_LIMIT: usize = 8;

#[derive(Serialize)]
pub struct Report {
    schema: &'static str,
    pub summary: summary::Summary,
    coverage: Option<Coverage>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Coverage {
    below: i64,
    products: usize,
    zero: usize,
    below_threshold: usize,
    examples: Vec<Example>,
}

#[derive(Serialize)]
struct Example {
    subject: String,
    reviews: i64,
}

impl Coverage {
    pub fn new(token: &str) -> Option<Self> {
        // Apply the same safe-integer bound as the files, but require a positive,
        // canonical decimal on the command line.
        if token.starts_with('0') || !token.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        let Count(below) = serde_json::from_str(token).ok()?;
        Some(Self {
            below,
            products: 0,
            zero: 0,
            below_threshold: 0,
            examples: Vec::with_capacity(EXAMPLE_LIMIT),
        })
    }

    pub fn observe(&mut self, subject: &str, stars: Stars) {
        if !subject.starts_with("product/") {
            return;
        }
        self.products += 1;
        // All five buckets fit together in i64. Only totals strictly below
        // the safe threshold can become JSON examples.
        let reviews = stars.iter().sum::<i64>();
        if reviews >= self.below {
            return;
        }
        self.zero += usize::from(reviews == 0);
        self.below_threshold += 1;

        let index = self
            .examples
            .partition_point(|old| (old.reviews, old.subject.as_str()) < (reviews, subject));
        if index == EXAMPLE_LIMIT {
            return;
        }
        // Reuse evicted key buffers even if the input is entirely reverse-sorted.
        let mut key = if self.examples.len() == EXAMPLE_LIMIT {
            self.examples.pop().unwrap().subject
        } else {
            String::new()
        };
        key.clear();
        key.push_str(subject);
        self.examples.insert(
            index,
            Example {
                subject: key,
                reviews,
            },
        );
    }

    pub fn finish(self, rows: Observations, inventory: Catalog, pin: String) -> Report {
        let summary = summary::summarize(rows, inventory, pin);
        Report {
            schema: "archway.reviews.rating-coverage.v1",
            coverage: summary.matched.then_some(self),
            summary,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::Observation;
    use serde_json::json;

    #[test]
    fn accepts_only_canonical_positive_safe_thresholds() {
        assert_eq!(Coverage::new("1").unwrap().below, 1);
        assert_eq!(
            Coverage::new("9007199254740991").unwrap().below,
            9_007_199_254_740_991
        );
        for bad in [
            "",
            "0",
            "01",
            "-1",
            "+1",
            " 1",
            "1\n",
            "1.0",
            "1e1",
            "８",
            "9007199254740992",
            "18446744073709551616",
        ] {
            assert!(Coverage::new(bad).is_none(), "{bad:?}");
        }
    }

    #[test]
    fn keeps_the_lowest_eight_by_count_then_exact_subject() {
        let mut counts = Coverage::new("3").unwrap();
        for id in ["z", "b", "a", "_", "Z", "A", "2", "10", "/"] {
            counts.observe(&format!("product/{id}"), [0, 1, 0, 0, 1]);
        }
        counts.observe("product/gid://example/42", [0; 5]);
        counts.observe("product/y", [0, 0, 1, 0, 0]);
        counts.observe("product/equal", [1, 1, 0, 1, 0]);
        counts.observe("store/empty", [0; 5]);
        counts.observe("group/product/empty", [0; 5]);
        assert_eq!(
            (counts.products, counts.zero, counts.below_threshold),
            (12, 1, 11)
        );
        let examples: Vec<_> = counts
            .examples
            .iter()
            .map(|row| (row.subject.as_str(), row.reviews))
            .collect();
        assert_eq!(
            examples,
            [
                ("product/gid://example/42", 0),
                ("product/y", 1),
                ("product//", 2),
                ("product/10", 2),
                ("product/2", 2),
                ("product/A", 2),
                ("product/Z", 2),
                ("product/_", 2),
            ]
        );
    }

    #[test]
    fn compares_large_bucket_sums_without_rounding_or_emitting_unsafe_totals() {
        let max = 9_007_199_254_740_991;
        let mut counts = Coverage::new("9007199254740991").unwrap();
        counts.observe("product/below", [max - 2, 1, 0, 0, 0]);
        counts.observe("product/equal", [max - 1, 1, 0, 0, 0]);
        counts.observe("product/above", [max; 5]);
        assert_eq!(
            serde_json::to_value(counts).unwrap(),
            json!({
                "below": max, "products": 3, "zero": 0, "belowThreshold": 1,
                "examples": [{"subject":"product/below", "reviews":max - 1}]
            })
        );
    }

    #[test]
    fn even_a_non_product_difference_withholds_every_product_result() {
        let mut counts = Coverage::new("5").unwrap();
        counts.observe("product/private", [0; 5]);
        let rows = Observations::from([
            (
                "product/private".into(),
                Observation::Compared {
                    delta: [0; 5],
                    expected: true,
                },
            ),
            (
                "group/other".into(),
                Observation::Compared {
                    delta: [1, 0, 0, 0, -1],
                    expected: true,
                },
            ),
        ]);
        let catalog = Catalog {
            subjects: 2,
            missing_from_both: vec![],
        };
        let report = counts.finish(rows, catalog, "a".repeat(64));
        assert!(!report.summary.matched);
        let encoded = serde_json::to_value(report).unwrap();
        assert_eq!(encoded.get("coverage"), Some(&json!(null)));
        assert_eq!(encoded["summary"]["ratingDelta"], 1);
        assert!(!encoded.to_string().contains("private"));
    }
}
