# Archway Reviews agent operating rules

Use this pack to export, validate, diff, and promote Archway Reviews tenant configuration (`archway.reviews.config.v1`).

## Operator rules

1. Run `validate` and `diff` before proposing a live `apply`.
2. Keep every review request template and customer message neutral across 1 to 5 stars under FTC 16 CFR 465.
3. Run external host sync (Shopify metafields, CDN purges, and partner syndication deliveries) as a separate operational step after applying database configuration.
