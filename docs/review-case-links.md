# Return to a review from a support case

In Studio, open **Settings → Integrations** and choose **Open review** in the delivery log. A link from a support ticket uses the same path, `/reviews?tab=published&review=<review UUID>`, relative to the Studio base path. Select the original store and sign in if prompted. Studio checks the current store and requests the review by ID, even if a saved filter excludes it. **Back to all reviews** returns to the feed. Changing tabs clears the target.

The page shows the current decided revision and its publication status. It can differ from the excerpt in the ticket. Open **Team follow-up** to read the store’s private notes. Only an authorized moderator or lead can load or change those details. Opening a link makes no assignment, publication change, ticket update or customer contact.

Studio ignores duplicate or invalid targets. If the linked review is unavailable, check your store and access. **Retry** repeats the lookup. A pending or erased review cannot be opened here. Team follow-up retains the existing claim and handoff rules. This link does not synchronize support case status or assign a named coworker.

## Local checks

Run `pnpm test:admin --maxWorkers=1 test/review-case-links.test.tsx test/follow-up.test.tsx test/w2c-integrations-panel.test.tsx` with frozen dependencies. The tests use synthetic reviews and store bindings. Provider delivery and installed-host acceptance remain open.

After building Studio, run `node scripts/check-review-case-link.mjs` with Playwright Core and Chromium available. Supply a new directory as the first argument to retain screenshots. The verifier uses synthetic GET responses to check a ticket link, explicit follow-up, return to the list and invalid links. The reported times include browser automation on the test machine.
