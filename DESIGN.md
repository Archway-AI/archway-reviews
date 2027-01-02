# Reviews design

This app follows the [Archway app design guide](https://github.com/Archway-AI/archway-ui/blob/main/DESIGN.md). Read that first. This file holds only what is true for Reviews.

`DESIGN.md` in `archway-console` lists the agreed drawings. This app's are 4.4 Reviews with Commerce and 4.2 Reviews inside Shopify.

## Today, 26 December 2026

- In its own window, every page is in the shared frame, with or without Console. Without Console the frame gets `console="none"`.
- On a Commerce store it uses its own menu in the shared frame. It is not a tab inside Commerce's menu yet.
- Inside Shopify admin or another host it draws no Archway frame. Inside Shopify, "All apps" in the header goes back to the Archway app's first page.
- The setup list has only steps the merchant can finish. "Schedule review requests" is left out where the deployment has no mail provider.
- Show “Opening Reviews…” until Studio is ready. If a Console link names only an organization, ask the operator to choose a store in Console before showing any reviews.
- Standalone live Studio silently starts Console OIDC PKCE sign-in on unauthenticated entry (preserving `store_id` and `returnTo`, with a 60-second anti-loop cooldown), while `?signed_out=1` and `?auth_error=` / `?error=` render a calm non-looping sign-in fallback.
- While the account changes, hide the previous Console menu. A link or session naming a store must match that store before the header can use its Console name, host or Shadow flag.
- The Reviews name and the current app in the app picker lead to the same Overview as the sidebar. They keep the app's base path and any valid store in the address, including when opening a new tab. Other apps keep the links Console provides.
- Shell chrome resolves the friendly store name from Console frame, derives operator avatar initials from the verified OIDC `name` claim, sets `<title>Archway Reviews</title>`, and surfaces a calm amber `Shadow` banner when shadow mode is active.
- Reviews opens a table of decided reviews with optional cards in Filter. Waiting hides ratings. Questions and Samples have menu entries, and settings has a separate menu. Shared search starts with actions. Enter 1–120 characters for up to five matches each in decided reviews, products and the latest 50 questions by text or author. The shared frame shows these limits even with no matches. Outside that range it only checks commands. Results stay in memory.
- Standalone Studio uses the tenant store name for its single organization. The session supplies no separate organization name. Console supplies the organization and app names when available. Settings that require a plan keep their approval step.
- Overview shows unfinished setup as one row under Needs you. The full checklist lives in Setup.
- Dates use the store time zone. The review panel adds the time and keeps reply and moderation actions in its footer. The list beside it keeps four columns at 460 px and above.
- Request counts describe current states across the store, including reminders. The most common exit reason comes from the same snapshot.
- Reviews opens on All reviews. The inbox offers shortcuts for published reviews without replies and store reviews. Save view keeps the applied filters and layout for the signed-in store and operator. Sharing is opt-in. Search text stays out of saved views. Advanced filters use UTC days, source, purchase verification, images, video, media presence and up to 20 products. Export ratings gives leads star counts for all matching decisions with a reminder to select Published for live totals. Needs review stays separate and rating-blind.
- Personal defaults restore filters and layout only before interaction. The All reviews drawer offers team-only follow-up on demand. Claim and release work, escalate, add tags and update one shared internal note. The feed shows assignment, escalation and tags. Note text stays out of the list and public replies. A stale draft requires an explicit reload.
- In product fit excerpts, **Check follow-up** shows whether another review is available. **Assign to me** claims that review after an explicit check. The open review keeps one team editor. Preserve keyboard focus and draft text during a list refresh.
- **Hand off to team** stages a claim release and escalation for the owner or a lead. **Save follow-up** applies both in one versioned update and refreshes the filtered list while keeping the drawer and unsent reply open. Another operator can select **Unassigned escalations** in All reviews to check for new handoffs and claim a review. Selecting it again refreshes the queue. This sends no messages and leaves the moderation decision unchanged.
- In All reviews, show the decided count on the tab and keep Published separate. The review index excludes text and customer details. Team reply templates insert a draft only. Private templates keep the public switch off until the text is cleared. Choosing private email manually switches off public visibility. Verify delivery before starting a new draft after a failed send.
- The hosted form keeps each product’s draft and files separate in page memory. Closing or reloading the page discards unsent drafts. Keep the next product disabled until uploads finish or time out. A fallback product never inherits an unavailable item’s rating.
- Open Overview with the shell and load other screens on demand. Keep the shell mounted during loading and on an asset failure. Never automatically reload during an import.
- In Catalog & feeds → Import, selecting or pasting a Yotpo, Judge.me or Okendo CSV starts an advisory local preview. Show counts, rating distributions and row numbers only. Clear stale results on source changes. Check against store sends the file only on request. The operator can download a row report. Run import remains a separate action.
- [Reviews parity and release criteria](docs/reviews-parity.md) compares the candidate with merchant workflows and records what still needs proof.
- On Overview, stores with published reviews or shadow mode collapse the `Finish setup` card into a single-line active summary strip with an expandable `View setup` toggle.
- Widgets lists the setup steps for a shop. The request schedule has no text for a new shop.
- Widgets is a visual theme customizer. It previews the storefront widget live at desktop, mobile and side by side, and saves through Plan then Approve. The Product reviews preview can show sample reviews or an empty example on all three layouts. A single status describes the empty list and names the storefront controls it leaves out. Switching examples leaves the draft alone and never reads or changes published reviews.
- On product pages shoppers can [filter reviews by variant and buyer answers](docs/storefront-filters.md). Show a variant picker when the store supplies choices. Keep the selected answers visible and removable. Clearing filters keeps the sort order. Ratings at the top always describe the full product.
- The request schedule includes a local sample-order preview with product exclusions, marketing consent, opt-out and cancellation scenarios. The published review drawer can compare product width mentions in the latest two 28-day periods on demand. Show the denominator, opposing evidence, and sparse-data fallback.
- Requests has an Email template tab. It edits the request email, previews it in a sandboxed frame at desktop and mobile widths, and sends a test email.
- Collect has a QR codes section that previews and downloads printable SVG codes for the store or a product.

## Where it is in the code

| Part                 | Path                                     |
| -------------------- | ---------------------------------------- |
| Frame                | `apps/admin/src/studio/ReviewsFrame.tsx` |
| Shell chrome helpers | `apps/admin/src/studio/shell-chrome.ts`  |
| What Console knows   | `apps/admin/src/studio/console-frame.ts` |
| Sign-in from Console | `apps/admin/src/studio/auth.ts`          |
| Pages and addresses  | `apps/admin/src/studio/routes.ts`        |

## The design for this app

What the shared design asks of this app and not of every app. It is not a list of what exists. That is under Today.

- Reviews always needs a store.
- On a Commerce store it is drawn inside Commerce's menu, under Apps. Its own pages are tabs below the title. The frame cannot do that yet. Until it can, use the app's own menu in `AppFrame` and say so under Today. See "Apps inside Commerce" in Console's `DESIGN.md`.
- The same Studio also opens inside Shopify admin, which has its own menu. There it draws no Archway frame.

## Look at it

`pnpm start` for the API and `pnpm start:admin` for the Studio.

Change this file in the same pull request as the screens.

## Queue, checkout and reply controls

Questions opens on Waiting. When the queue is empty, See all questions clears the filters. Only an empty, unfiltered first page says “No questions yet”. The navigation shows loading counts while setup refreshes and leaves stale counts out.

Drag a checkout block within its placement or focus the handle and use the up and down arrow keys. Edit opens the panel. Move up and Move down sit beside Show at checkout.

A reply with an invalid buyer address marks that field and keeps sending disabled. Post reply publishes. Send email is private. Post and email does both. The drawer footer repeats the selected email destination beside the action. When delivery is unconfirmed, it points to the available status check and distinguishes a matching reply from changed text or address without showing the address. A changed or unrecognized attempt warns that two emails could go out. Choosing private email does not hide an earlier public reply.

For questions limited to purchased variants, Product ID and Variant IDs stay visible with their validation errors. The reward card explains a pending or failed review check beside Issue reward. Team reply templates explain an existing draft before the first template. The checkout setup warning shows how to allow another origin.
