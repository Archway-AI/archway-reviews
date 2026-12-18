---
name: manage-reviews-config
description: Export, validate, diff, and safely apply declarative Archway Reviews tenant settings via JSON, CLI, or MCP without using an Admin UI. Use when auditing drift, promoting staging settings to production, or updating moderation policies, review requests, widgets, Checkout CRO blocks, incentives, product review groups, outbound webhooks, or retail syndication targets. Do NOT use for individual review moderation decisions or customer data erasure.
allowed-tools: reviews_config_export reviews_config_validate reviews_config_diff reviews_config_apply
---

# Manage Reviews Config as Code

## Workflow

1. Export current live tenant configuration (`reviews_config_export` or `archway-reviews config export`).
2. Edit the committed JSON file (`reviews/config.example.json` and optional `reviews/overlays/<env>.json`), keeping all credentials as `{ "$secretRef": "..." }` pointers.
3. Validate offline (`archway-reviews config validate reviews/config.example.json --overlay reviews/overlays/staging.example.json --json`) and confirm zero errors.
4. Run `reviews_config_diff` (or `archway-reviews config diff` / `drift`) to inspect resource-level creates, updates, deletes, unmanaged items, risk level, and `plan_hash`.
5. Run a dry-run preview via `reviews_config_apply` (`dry_run: true`) and present the Decision Card to an authorized human operator.
6. Only after explicit human approval, apply with `dry_run: false`, `confirm: true`, `expected_revision` (`If-Match`), `plan_hash`, and an `idempotency_key`.
7. Re-run `diff` / `drift` to confirm `in_sync: true` (exit code `0`).

## Safety Guards

- Never pass `prune: true` unless every deletion in the diff has been explicitly reviewed.
- Never weaken moderation checks or enable `auto_publish_clean` without reviewing the `high` risk warning.
- Audit `permissions.json`, `mcp.json`, and `archway.manifest.json` with `archway-reviews permissions audit` and `archway-reviews pack verify` in CI.
