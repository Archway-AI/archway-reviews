use crate::{integer::Count, read_file, safe_key};
use serde::Deserialize;
use std::path::Path;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Receipt {
    schema: String,
    host: String,
    vendor: String,
    store: String,
    account: String,
    tenant_id: String,
    lifecycle_generation: String,
    cutoff_unix_ms: Count,
    pub source: Vec<String>,
    pub candidate: Vec<String>,
    inventory: Catalog,
}

#[derive(Deserialize)]
#[serde(untagged)]
enum Catalog {
    Single(String),
    Pages(Vec<String>),
}

fn tenant_id(id: &str) -> bool {
    id.len() == 36
        && id.bytes().enumerate().all(|(i, c)| match i {
            8 | 13 | 18 | 23 => c == b'-',
            14 => (b'1'..=b'8').contains(&c),
            19 => matches!(c.to_ascii_lowercase(), b'8' | b'9' | b'a' | b'b'),
            _ => c.is_ascii_hexdigit(),
        })
}

impl Receipt {
    pub fn is_okendo(&self) -> bool {
        self.vendor == "okendo"
    }

    pub fn inventory(&self) -> &[String] {
        match &self.inventory {
            Catalog::Single(pin) => std::slice::from_ref(pin),
            Catalog::Pages(pins) => pins,
        }
    }

    // The second comparison ends at the first one's source. Compare the
    // ordered catalog pins, including v1 and an equivalent single-page v2.
    pub fn controls(&self, primary: &Self) -> bool {
        self.host == primary.host
            && self.vendor == primary.vendor
            && self.store == primary.store
            && self.account == primary.account
            && self.tenant_id == primary.tenant_id
            && self.lifecycle_generation == primary.lifecycle_generation
            && self.cutoff_unix_ms.0 == primary.cutoff_unix_ms.0
            && self.candidate == primary.source
            && self.inventory() == primary.inventory()
    }

    pub fn read(path: &Path, pin: &str) -> Option<Self> {
        let bytes = read_file(path, 16_384, Some(pin))?;
        // Derived structs also accept positional arrays. Require an object and
        // decode it directly so duplicate field names remain visible to serde.
        if !bytes.trim_ascii_start().starts_with(b"{") {
            return None;
        }
        let r: Self = serde_json::from_slice(&bytes).ok()?;
        let generation = &r.lifecycle_generation;
        let version_matches = matches!(
            (r.schema.as_str(), &r.inventory),
            ("archway.reviews.rating-files.v1", Catalog::Single(_))
                | ("archway.reviews.rating-files.v2", Catalog::Pages(_))
        );
        (version_matches
            && matches!(r.host.as_str(), "shopify" | "commerce")
            && matches!(r.vendor.as_str(), "judgeme" | "okendo" | "yotpo")
            && safe_key(&r.store)
            && safe_key(&r.account)
            && tenant_id(&r.tenant_id)
            && (1..=19).contains(&generation.len())
            && !generation.starts_with('0')
            && generation.bytes().all(|c| c.is_ascii_digit())
            && generation.parse::<i64>().is_ok()
            && r.cutoff_unix_ms.0 > 0)
            .then_some(r)
    }
}
