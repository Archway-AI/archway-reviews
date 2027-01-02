# Security policy

Archway Reviews stores buyer names, email addresses, phone numbers, order references and store
access tokens. We treat reports about it seriously and answer every one.

## Report a vulnerability

Report privately through GitHub:
**[Security > Report a vulnerability](https://github.com/Archway-AI/archway-reviews/security/advisories/new)**
or email `security@archwayai.com`.

Do not open a public issue, pull request or discussion for a security problem.

Include what you can:

- the affected version or commit, and the component (API, Studio, widgets, an extension, the CLI)
- the steps to reproduce, or a proof of concept
- what an attacker gains, and what they need first (an account, a store, a network position)

Test only against your own installation. Never access, change or delete data that is not yours,
never degrade a service for others, and stop and report as soon as you reach real customer data.
We will not pursue research that follows these rules.

## What happens next

| Step                              | Target                                                                        |
| --------------------------------- | ----------------------------------------------------------------------------- |
| We confirm we received the report | 3 business days                                                               |
| We confirm or reject the issue    | 10 business days                                                              |
| Fix released for a critical issue | 30 days                                                                       |
| Fix released for other issues     | 90 days                                                                       |
| Public advisory                   | When the fix ships, or 90 days, whichever is first, unless we agree otherwise |

We credit reporters in the advisory unless you ask us not to. We request a CVE for every confirmed
issue that affects a released version.

## Supported versions

| Version              | Security fixes |
| -------------------- | -------------- |
| Latest `0.x` release | Yes            |
| `main`               | Yes            |
| Older `0.x` releases | No             |

Before 1.0, fixes ship in a new release only. Upgrade to the latest release to get them.

## Scope

In scope:

- **Personal data.** Buyer names, email addresses, phone numbers, order data, and erasure under
  `customers/redact` and `shop/redact`.
- **Tenant isolation.** Row level security (`FORCE ROW LEVEL SECURITY`), the `reviews_app` role,
  `SECURITY DEFINER` functions and `scripts/grant-app-role.sql`. Any way for one store to read or
  change another store's data is critical.
- **OAuth and sessions.** Shopify and Archway Commerce install flows, Studio's OAuth 2.1 sign-in,
  Shopify App Bridge session tokens, admin HMAC signatures, token custody and the keyring.
- **Webhooks.** Signature checks and replay protection for Shopify, Commerce, mail, SMS and video
  provider webhooks.
- **Media.** Upload validation, JPEG handling, signed upload and collection links, video
  processing.
- **Storefront and checkout.** The widgets, the public read and write APIs, signed checkout blocks
  and cart tokens, rate limits.
- **Config as code and MCP.** Permission checks, destructive-apply guards and secret references in
  `archway.reviews.config.v1`.

Out of scope:

- vulnerabilities in a third-party service (Shopify, a mail or SMS provider) rather than in our use
  of it; report those to the vendor
- findings that need a compromised server, database owner role or operator machine
- missing hardening headers or rate limits without a working exploit
- denial of service by traffic volume
- settings an operator chose against the documentation, such as `NODE_ENV=development` or a
  superuser database role in production
