# Archway Reviews Agent Operating Rules

Use this pack to inspect, validate, diff, and promote Archway Reviews tenant configuration (`archway.reviews.config.v1`) without clicking through an Admin UI.

## Non-Negotiable Rules

1. Never store raw API keys, OAuth tokens, signing secrets, or customer PII in `config.json`, overlays, `mcp.json`, or Markdown templates. Use `{ "$secretRef": "env:..." }`, `custody:...`, `vault:...`, `doppler:...`, or `connect:...` pointers only.
2. Never configure rating- or sentiment-gated moderation, review request, or incentive rules (FTC 16 CFR 465). Every honest 1-5 star review follows identical publication, request, and incentive rules.
3. Always run `validate` and `diff` before proposing any live `apply`.
4. Live `config apply` (`reviews_config_apply` with `dry_run: false`) is person-only and requires `confirm: true`, a verified `plan_hash`, and `expected_revision` (`If-Match`).
5. Applying declarative DB config never silently pushes external host mutations (Shopify metafields, CDN purges, partner syndication deliveries). External sync remains an explicit operational step.
6. Keep `permissions.json` default-deny with explicit tool allowlists and approval gates. Audit both config drift and permission drift in CI.
