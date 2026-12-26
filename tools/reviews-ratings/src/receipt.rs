use crate::{read_file, safe_key};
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
    cutoff_unix_ms: f64,
    pub source: Vec<String>,
    pub candidate: Vec<String>,
    pub inventory: String,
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
    pub fn read(path: &Path, pin: &str) -> Option<Self> {
        let bytes = read_file(path, 16_384, Some(pin))?;
        // Derived structs also accept positional arrays. Require an object and
        // decode it directly so duplicate field names remain visible to serde.
        if !bytes.trim_ascii_start().starts_with(b"{") {
            return None;
        }
        let r: Self = serde_json::from_slice(&bytes).ok()?;
        let generation = &r.lifecycle_generation;
        (r.schema == "archway.reviews.rating-files.v1"
            && matches!(r.host.as_str(), "shopify" | "commerce")
            && matches!(r.vendor.as_str(), "judgeme" | "okendo" | "yotpo")
            && safe_key(&r.store)
            && safe_key(&r.account)
            && tenant_id(&r.tenant_id)
            && (1..=19).contains(&generation.len())
            && !generation.starts_with('0')
            && generation.bytes().all(|c| c.is_ascii_digit())
            && (1.0..=9_007_199_254_740_991.0).contains(&r.cutoff_unix_ms)
            && r.cutoff_unix_ms.fract() == 0.0)
            .then_some(r)
    }
}
