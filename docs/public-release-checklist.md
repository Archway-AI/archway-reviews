# Public release checklist

Use this checklist to move the private `v1.0.0-rc.1` release candidate to a public repository, and
then to a Show HN or Product Hunt launch. Do the three parts in order. Do not tick a box without
the evidence it names.

Keep the evidence in a private release record, not in this repository. It holds store domains,
order numbers and run IDs.

## Before you start

- [ ] The `verify` job in `.github/workflows/ci.yml` passed on the release commit. Record the
      commit SHA and the run URL.
- [ ] Set `version` in `package.json` to `1.0.0-rc.1`. The MCP server, `/mcp/manifest` and their
      tests use the package version. Verify that `CLI_VERSION` in `src/cli/reviews-cli.ts` also
      reports `1.0.0-rc.1`. Update it if it still uses a literal.
- [ ] Run `pnpm openapi:generate` and include the regenerated `schemas/openapi.v1.json` in the release commit.
- [ ] Replace `Unreleased` in `CHANGELOG.md` with a dated `1.0.0-rc.1` section.
- [ ] Confirm that `pnpm openapi:check` and `pnpm test` pass.
- [ ] The Partner Dashboard approved protected customer data access at Level 2. Record the approval
      date. Without it, a live store cannot install the app.

## 1. Shopify Partner development-store acceptance

CI never installs the app on a Shopify store. Run these 8 items on a Partner development store
with the release commit deployed behind HTTPS. Item 7 needs a development store with Shopify Plus
checkout features.

1. [ ] **Deploy.** Run `shopify app deploy` from the release commit. Record the Shopify CLI
       version, the app version it created and the list of extensions it deployed.
2. [ ] **Managed install and token exchange.** Install the app on the development store from the
       Partner Dashboard. Record the install time, a `GET /v1/admin/setup` response that lists no
       missing scopes, and the public key that appeared in the shop metafield without a paste.
3. [ ] **Order and fulfillment webhooks.** Place a test order and fulfill it. Record the order
       number, the webhook deliveries in the Partner Dashboard with HTTP `200`, and the review
       request that the order scheduled in Studio.
4. [ ] **Privacy compliance webhooks.** Send a customer data request and a customer erasure from
       the store admin, then uninstall the app. Record the `customers/data_request` export under
       **Settings -> Privacy requests**, the `customers/redact` delivery and the `shop/redact`
       delivery. Shopify sends `shop/redact` 48 hours after the uninstall.
5. [ ] **Theme app embed and blocks.** Turn on **Archway Reviews Core** and add all six blocks to a
       product page in the theme editor. Record a screenshot of each block and the transfer size of
       `archway-reviews.js` from the browser network panel.
6. [ ] **Thank you and Order status blocks.** Add both blocks in the checkout editor and place an
       order. Record a screenshot of each block with the order number.
7. [ ] **In-checkout block.** Add the `purchase.checkout.block.render` block on the Plus
       development store. Record a screenshot of the block in a live checkout.
8. [ ] **Shopify Flow.** Build one workflow that starts from an Archway Reviews trigger and one that
       runs an Archway Reviews action. Record both Flow run IDs and the matching delivery in
       Studio's Flow delivery list.

When an item fails, record the failure, fix it in a new release candidate and start this part
again on the new commit.

## 2. Public git history scrub

The private `origin/main` history holds snapshots from before the clean-room commits, and some of
them name private brands. Making the repository public exposes every commit on every branch and
tag. GitHub also keeps pull request refs (`refs/pull/*`), and you cannot rewrite or delete those.
Because of that, publish a new repository from a one-commit export. Keep the old repository
private.

### Export the release commit as one orphan commit

Run these commands in an empty directory. Replace `<release-sha>` with the commit from
[Before you start](#before-you-start).

```sh
git clone --single-branch --no-tags https://github.com/Archway-AI/archway-reviews.git export
cd export
git checkout --orphan public-main <release-sha>
git commit -s -m "feat: Archway Reviews 1.0.0-rc.1"
git branch -D main
git branch -m public-main main
git remote remove origin
git reflog expire --expire=now --all
git gc --prune=now
```

`git checkout --orphan` keeps the tree of `<release-sha>` and drops its history. Set the commit
author to the project identity before `git commit`. Push `main` only to the new, empty repository.

If you must keep the existing repository for its issues and stars, use `git filter-repo` instead.
Run it on a fresh `git clone --mirror`, with `--replace-text` for each private name and `--mailmap`
for each private author. Force-push every ref, then ask GitHub Support to remove cached views and
pull request refs. This path rewrites every commit SHA and closes every open pull request.

### Verify the export

Run these checks in the export. Put the private brand list in `FORBIDDEN_BRAND_PATTERNS` as a
comma-separated list. Take it from the repository variable of the same name. Never commit it.

```sh
git rev-list --all --count
RE=$(printf '%s' "$FORBIDDEN_BRAND_PATTERNS" | sed 's/,/|/g')
git rev-list --all | xargs git grep -I -i -l -E "$RE" | wc -l
git log --all --format='%an%n%ae%n%cn%n%ce%n%B' | grep -i -c -E "$RE"
pnpm install && pnpm boundaries:check
```

- [ ] The first command prints `1`.
- [ ] The second and third commands print `0`. The second scans every file in every commit. The
      third scans author names, emails and commit messages.
- [ ] `pnpm boundaries:check` passes with `FORBIDDEN_BRAND_PATTERNS` set.
- [ ] A secret scanner of your choice found nothing in the export.

Record the four results and the export commit SHA.

## 3. Distribution publish order

Publish in this order. Each step depends on the one before it.

1. [ ] **Push the export.** Push `main` to the new repository while it is still private. Set the
       `FORBIDDEN_BRAND_PATTERNS` repository variable. Record the URL of the passing `verify` run.
2. [ ] **Publish `@archwayai/reviews-widgets` to npm.** In a clean Git checkout the package
       folder tracks `README.md`, `LICENSE`, `NOTICE`, `types/` and its source files, but not
       `dist/`. The `prepack` script in `packages/reviews-widgets/package.json` builds `dist/`
       during `npm pack` and `npm publish`. Run these commands from `packages/reviews-widgets`
       and check the file list that `npm pack --dry-run` prints.

   ```sh
   pnpm build --check
   npm pack --dry-run
   npm publish --access public
   npm view @archwayai/reviews-widgets version dist.integrity
   ```

   Record the version and the integrity hash. Then change the README's React section to install
   the package from npm.

3. [ ] **Make the repository public.** GitHub Pages on a private repository needs a paid plan, so
       the next step comes after this one on a free plan.
4. [ ] **Turn on GitHub Pages for `docs/demo/`.** Under **Settings -> Pages**, set the source to
       **GitHub Actions**. Run `gh workflow run pages-demo.yml`. Record the Pages URL and open it.
       Then add the URL to the README next to the `docs/demo/index.html` link.
5. [ ] **Tag `v1.0.0-rc.1`.** The tag starts `.github/workflows/release-images.yml`.

   ```sh
   git tag -s v1.0.0-rc.1 -m "Archway Reviews 1.0.0-rc.1" <export-sha>
   git push origin v1.0.0-rc.1
   gh run watch
   ```

   A prerelease tag writes `v1.0.0-rc.1` and `sha-<12 hex>` on both images. It does not move
   `v1.0` or `latest`.

6. [ ] **Verify the images and the provenance manifest.**

   ```sh
   gh run download <run-id> -n release-images-manifest
   gh attestation verify release-images-manifest.json --repo <owner>/<new-repository>
   docker buildx imagetools inspect ghcr.io/archway-ai/archway-reviews:v1.0.0-rc.1
   docker buildx imagetools inspect ghcr.io/archway-ai/archway-reviews-studio:v1.0.0-rc.1
   ```

   Each `imagetools inspect` must list `linux/amd64` and `linux/arm64`. Each digest must match
   `release-images-manifest.json`. A run without that artifact is not a complete release. Its
   job summary lists the recovery steps.

7. [ ] **Make both GHCR packages public.** New GHCR packages start private. Pull both images from
       a signed-out machine and record the result.
8. [ ] **Launch.** Post to Show HN or Product Hunt only after every box above is ticked. Link the
       README, the demo and the [open operational gaps](../README.md#open-operational-gaps).
