## Why

<!-- The problem this solves. Link the issue. -->

## What changed

## Verification

<!-- The commands you ran and their result. See CONTRIBUTING.md for the full list. -->

- [ ] `pnpm typecheck`, `pnpm lint`, `pnpm boundaries:check`, `pnpm db:contracts:check`
- [ ] `pnpm test` (PostgreSQL) and `pnpm test:admin`
- [ ] A new migration takes the next number, and `scripts/grant-app-role.sql` and `migrations/schema.sql` are updated
- [ ] Merchant-facing copy stays neutral across 1 to 5 stars (FTC 16 CFR 465)
- [ ] `DESIGN.md` is updated for a Studio screen change
- [ ] `CHANGELOG.md` has a line under `[Unreleased]` for a user-visible change
- [ ] Every commit is signed off (`git commit -s`)
