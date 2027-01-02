---
name: manage-reviews-config
description: Export, validate, diff, and apply declarative Archway Reviews tenant settings via JSON, CLI, or MCP. Use when auditing drift, promoting staging settings to production, or updating moderation policies, review requests, widgets, Checkout CRO blocks, incentives, product review groups, outbound webhooks, retail syndication targets, or ecosystem integrations (Klaviyo, helpdesks, loyalty). Do not use for individual review moderation decisions or customer data erasure.
allowed-tools: reviews_config_export reviews_config_validate reviews_config_diff reviews_config_apply
---

# Manage Reviews config as code

## Workflow

1. Export the live tenant configuration with `reviews_config_export` or `archway-reviews config export`.
2. Edit `reviews/config.example.json` and any `reviews/overlays/<env>.json` file.
3. Validate offline with `archway-reviews config validate reviews/config.example.json --overlay reviews/overlays/staging.example.json --json`.
4. Run `reviews_config_diff` or `archway-reviews config diff` to inspect changes, risk level, and `plan_hash`.
5. Run `reviews_config_apply` with `dry_run: true` and present the diff to an authorized human lead.
6. After explicit human approval, apply with `dry_run: false`, `confirm: true`, `expected_revision`, `plan_hash`, and an `idempotency_key`.
7. Re-run `diff` to confirm `in_sync: true`.

## Approval guards

- Review every deletion in the diff before passing `prune: true`. When the diff removes something, the live apply also needs `authorize_destructive: true`, from a signed-in lead.
- Review the `high` risk warning with a human lead before weakening moderation checks, widening auto-publishing (`auto_publish_clean`, or `auto_publish_verified_only` when nothing auto-published before) or enabling `auto_publish_clean_media`. Removing `custom_profanity_words` is a `medium` risk.
- SMS: `request_policy.sms.sms_delay_hours_after_email` (0 to 168, omit for 0) holds the first text back after the order's first email.
- Helpdesks: `triggers` adds more triggers on top of `trigger_on`, and `low_rating_max` (1, 2 or 3, omit for 2) sets the top rating of `low_rating_published`.
- Loyalty: a `smile` or `loyaltylion` connector whose credential is the native API envelope may leave `endpoint_url` out; it exports as `null`. Every other provider needs it.
- Give every integration credential as `credential_ref: { "$secretRef": "env:..." }`. Only a person may change `outbound_webhooks`, `retail_syndication_targets` or `ecosystem_integrations`; an agent export shows them as `redacted_sections`.
