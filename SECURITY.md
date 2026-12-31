# Security policy

## Reporting a vulnerability

Do not open a public GitHub issue for suspected security vulnerabilities.

Report vulnerabilities privately through [GitHub Security Advisories](https://github.com/Archway-AI/archway-reviews/security/advisories/new) or email `security@archwayai.com` with:

- The affected endpoint, package, or migration
- Steps to reproduce or a minimal proof of concept
- Impact assessment (for example tenant isolation, authentication bypass, XSS, or secret exposure)

We acknowledge reports within 3 business days and coordinate disclosure after a fix is verified.

## Security architecture highlights

- **Tenant isolation.** Every tenant-scoped table enforces PostgreSQL 18 `ENABLE + FORCE ROW LEVEL SECURITY` via transaction-local `app.workspace_id`. Production runs under the least-privilege `reviews_app` role (`NOSUPERUSER NOBYPASSRLS`) with `REQUIRE_STRICT_DB_ROLE=true`.
- **Startup secret validation.** `src/runtime/config.ts` rejects missing secrets, short keys (<32 bytes), placeholder prefixes (`REPLACE_WITH_`, `CHANGE_ME`), and non-TLS remote PostgreSQL connections in production.
- **No raw secrets in profiles.** Config-as-Code profiles (`archway.reviews.config.v1`) accept secret-manager slot references (`$secretRef`) only and reject plaintext credentials.
- **Hardened browser surfaces.** Storefront widgets render inside Shadow DOM with XSS-safe JSON-LD serialization. Studio enforces strict CSP headers, hashed inline pre-paint scripts, and explicit frame-ancestor allowlists.
