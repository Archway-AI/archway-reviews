# Ask a question about products in a group

Use a product group from the current store to fill in a list of product IDs. The question keeps a copy of those IDs. Adding or removing a group member later leaves the saved question unchanged.

1. In Studio, open **Collect → Custom questions**. Edit a question or start a new one.
2. Under **Where it shows**, choose **Only these products**. Keep any IDs you already typed.
3. Select **Choose product group** and pick a group. Check its name, key and count. **Refresh groups** clears the selection and loads the latest membership.
4. Select **Add products to draft**. The editor appends only IDs absent from the draft. Review the complete list and remove any unwanted products.
5. Select **Add question** or **Save question** to save the list. **Cancel** discards the draft.

For example, a draft already lists the mug from a two-product brew set. Adding the set appends the kettle. If the kettle later leaves the group, edit the question and remove the kettle ID yourself.

## Limits and access

Each question allows up to 500 product IDs. The editor leaves the draft intact if a group is empty, contains invalid or duplicate IDs, or would exceed the limit. Correct duplicate IDs in the draft before adding products. If a group refresh fails, retry or enter the IDs by hand.

The picker uses the current store’s own product groups. It excludes incoming shares. Live stores must be verified and outside shadow mode. The server checks the operator’s existing permission to save questions. Copying a group changes only the draft and sends no review request.

Studio hides the question list and draft while it checks your store. When the same store is verified again, your edits return. Select the group again before copying. Switching stores or changing sessions starts a fresh workspace, so save any edits before switching.

The saved target uses the existing product list on Shopify Plus and Archway Commerce. Group names, membership rules and category data are absent from the question. A question for **Only these purchased variants** still requires a qualifying order.

## Local checks

Run `pnpm test:admin --maxWorkers=1 test/custom-questions-panel.test.tsx test/fit-variants.test.tsx` with frozen dependencies. After building Studio, run `node scripts/check-question-targets.mjs` with Playwright Core and Chromium available. Supply a new directory as the first argument to retain screenshots. The verifier uses the in-memory sample store to check keyboard navigation, cancel, save and reopen. The reported times include browser automation on the test machine.
