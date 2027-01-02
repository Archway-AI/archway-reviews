# Reviews design

This app follows the [Archway app design guide](https://github.com/Archway-AI/archway-ui/blob/main/DESIGN.md). Read that first. This file holds only what is true for Reviews.

`DESIGN.md` in `archway-console` lists the agreed drawings. This app's are 4.4 Reviews with Commerce and 4.2 Reviews inside Shopify.

## Today, 26 December 2026

- In its own window, every page is in the shared frame, with or without Console. Without Console the frame gets `console="none"`.
- On a Commerce store it uses its own menu in the shared frame. It is not a tab inside Commerce's menu yet.
- Inside Shopify admin or another host it draws no Archway frame. Inside Shopify, "All apps" in the header goes back to the Archway app's first page.
- The setup list has only steps the merchant can finish. "Schedule review requests" is left out where the deployment has no mail provider.
- Standalone live Studio silently starts Console OIDC PKCE sign-in on unauthenticated entry (preserving `store_id` and `returnTo`, with a 60-second anti-loop cooldown), while `?signed_out=1` and `?auth_error=` / `?error=` render a calm non-looping sign-in fallback.
- Shell chrome resolves the friendly store name from Console frame, derives operator avatar initials from the verified OIDC `name` claim, sets `<title>Archway Reviews</title>`, and surfaces a calm amber `Shadow` banner when shadow mode is active.
- Reviews opens a table of decided reviews with optional cards in Filter. Waiting hides ratings. Questions and Samples have menu entries, and settings has a separate menu. Search uses the existing review and product search methods and the latest 50 questions. Results stay in memory.
- Standalone Studio uses the tenant store name for its single organization. The session supplies no separate organization name. Console supplies the organization and app names when available. Settings that require a plan keep their approval step.
- Overview shows unfinished setup as one row under Needs you. The full checklist lives in Setup.
- Dates use the store time zone. The review panel adds the time and keeps reply and moderation actions in its footer. The list beside it keeps four columns at 460 px and above.
- Request counts describe current states across the store, including reminders. The most common exit reason comes from the same snapshot.
- Reviews opens on All reviews. The inbox offers shortcuts for published reviews without replies and store reviews. Save view keeps the applied filters and layout for the signed-in store and operator. Sharing is opt-in. Search text stays out of saved views. Advanced filters use UTC days, source, purchase verification, images, video, media presence and up to 20 products. Export ratings gives leads star counts for all matching decisions with a reminder to select Published for live totals. Needs review stays separate and rating-blind.
- Personal defaults restore filters and layout only before interaction. The All reviews drawer offers team-only follow-up on demand. Claim and release work, escalate, add tags and update one shared internal note. The feed shows assignment, escalation and tags. Note text stays out of the list and public replies. A stale draft requires an explicit reload.
- In product fit excerpts, **Check follow-up** shows whether another review is available. **Assign to me** claims that review after an explicit check. The open review keeps one team editor. Preserve keyboard focus and draft text during a list refresh.
- **Hand off to team** stages a claim release and escalation for the owner or a lead. **Save follow-up** applies both in one versioned update and refreshes the filtered list while keeping the drawer and unsent reply open. Another operator can select **Unassigned escalations** in All reviews to check for new handoffs and claim a review. Selecting it again refreshes the queue. This sends no messages and leaves the moderation decision unchanged.
- In All reviews, show the decided count on the tab and keep Published separate. The review index excludes text and customer details. Team reply templates insert a draft only. Private templates keep the public switch off until the text is cleared. Choosing private email manually switches off public visibility. Verify delivery before starting a new draft after a failed send.
- The hosted form keeps each product's draft and files separate in page memory. Closing or reloading the page discards unsent drafts. Keep the next product disabled until uploads finish or time out. A fallback product never inherits an unavailable item's rating.
- Open Overview with the shell and load other screens on demand. Keep the shell mounted during loading and on an asset failure. Never automatically reload during an import.
- In Catalog & feeds → Import, selecting or pasting a Yotpo, Judge.me or Okendo CSV starts an advisory local preview. Show counts, rating distributions and row numbers only. Clear stale results on source changes. Check against store sends the file only on request. The operator can download a row report. Run import remains a separate action.
- [Reviews parity and release criteria](docs/reviews-parity.md) compares the candidate with merchant workflows and records what still needs proof.
- On Overview, stores with published reviews or shadow mode collapse the `Finish setup` card into a single-line active summary strip with an expandable `View setup` toggle.
- Widgets lists the setup steps for a shop. The request schedule has no text for a new shop.
- Widgets is a visual theme customizer. It previews the storefront widget live at desktop, mobile and side by side, and saves through Plan then Approve.
- On product pages shoppers can [filter reviews by variant and buyer answers](docs/notes/storefront-filters.md). Show a variant picker when the store supplies choices. Keep the selected answers visible and removable. Clearing filters keeps the sort order. Ratings at the top always describe the full product.
- The request schedule includes a local sample-order preview with product exclusions, marketing consent, opt-out and cancellation scenarios. The published review drawer can compare product width mentions in the latest two 28-day periods on demand. Show the denominator, opposing evidence, and sparse-data fallback.
- Requests has an Email template tab. It edits the request email, previews it in a sandboxed frame at desktop and mobile widths, and sends a test email.
- Collect has a QR codes section that previews and downloads printable SVG codes for the store or a product.
- In Catalog & feeds → Groups, the group panel ends with Delete group. It asks first and says the products and their reviews stay. Deleting closes the panel and reloads the list.
- A `?review=` link in All reviews opens the review even when it is not on the first page. Studio loads the decided review and finds its row by its own words. Only when that fails does the page say the link could not be opened.
- In Settings → Integrations, the loyalty delivery address may stay empty for Smile.io and LoyaltyLion when the credential holds the provider's API keys. Helpdesk routing set through config (more triggers, the low-rating cutoff) is kept when the form is saved, and the trigger note shows the cutoff in use.

## Self-hosted and lead screens, 1 January 2027

- **Local password sign-in.** A self-hosted Studio with no identity provider shows one Admin password field. A wrong password says so. When the password is right but the Reviews API refuses Studio's signature, the form says `ADMIN_HMAC_SECRET` must match on both and sets no cookie, so the page never loops back to "Your session ended". Sign out ends every browser's session at once. The cookie is `Secure` whenever Studio is reached over https, a TLS proxy included.
- **Self-hosted billing.** Billing shows that self-hosted mode unlocks all features with no plans, prices or upgrade prompts when Studio sets `STUDIO_BILLING_ENABLED=false` or `BILLING_MODE=disabled`, or when the API reports `billingMode: "disabled"`. Setting it on the API alone is enough. A support link appears only when `STUDIO_SUPPORT_URL` is set. Enterprise's Contact sales uses that link too and shows no link without it.
- **Reviews CSV export.** Export CSV downloads every matching review with its text. Studio streams the file from the API as it arrives, so a large store's file has no size cap.
- **One-off review request.** Collect has a card that asks one customer to review one product. **Schedule request** runs the normal request rules and delay. The result is one plain sentence: scheduled, already requested, suppressed, opted out, no marketing consent, email not set up, and so on. Raw status codes never show.
- **Privacy requests.** Settings has a Privacy requests tab for store leads. It lists the GDPR `customers/data_request` exports that have not expired, newest first, with a count badge, Load more, and **Download JSON** for each, which saves the export exactly as the API holds it.
- **Backfill past orders.** Settings → Setup has a lead card that reads past orders from the store. Keep Verified Buyer badges stores orders only, so imported reviews can be matched to a purchase. Invite recent buyers also schedules first review requests for the last 1 to 365 days. Each run does one 50-order batch and shows orders read, orders saved, requests scheduled and any orders truncated past 250 line items. **Continue next batch** carries on the same window, and the card says when the store returned only part of it.
- **Safe migration mode and cutover.** New stores start with product rating metafield sync off so imports and rehearsals never overwrite an incumbent reviews app. Settings → Setup separates Installed and Authorized status, lists granted scopes, shows any token exchange error with a **Reconnect Shopify** action, and includes a lead-only **Activate cutover** card that requires confirming the previous app is disabled before turning metafield sync on.
- **Overlap re-moderation and reply visibility.** Re-importing an overlapping CSV opens rating-blind re-moderation items in Reviews → Re-moderation so a lead can keep existing content, accept incoming changes or hold a review offline. Importing replies without an explicit visibility column keeps them hidden until the merchant checks the public-reply confirmation toggle. Non-lead moderators see clear lead-only notices instead of dead buttons.
- **Config apply with removals.** When a config plan removes settings, the list of removals shows first and Apply stays off until the person ticks the confirmation.
- **Shopper answers.** An answer imported from another platform is labelled Shopper and never carries a Verified Buyer badge.
- **Overlap conflicts after R5.** Resolving a conflict sends the review revision Studio saw. When a newer import or review edit got there first, the panel says so in place, reloads the open list and clears the selection; nothing is overwritten. The success line says what happened to the review: kept, held offline, updated live, or moved to the moderation queue. A card shows incentive and affiliation badges when the export changed a disclosure. When only the incentive kind changed, the badge names the new kind, for example "Incentive changed to free product". Each incoming reply says Public reply, Private reply, or that its visibility is unspecified and it will stay private. **Accept incoming** on a legacy conflict, opened before imports recorded the review's revision, is pinned to the live revision the lead just saw.
- **Import preview and reconciliation.** The local preview splits reviews into Published, Pending (when the engine reports a moderation deadline) and Held back, and replies into ready public, ready private and discarded, with row numbers and reasons for discarded replies. The import result adds replies dropped, pictures and videos not copied, and **Download reconciliation report (JSON)**, which saves the server's report or one built from the result counts. A file in parts has one report for the whole file, whether it ran fresh, was resumed after an interruption or was retried after it completed. The import in Activity offers the same download, with every part merged.
- **Checkout experiments stay pre-purchase.** An experiment can use only the three pre-purchase checkout slots, and the form says to use static blocks for Thank You and Order Status pages. A draft that already holds a post-purchase slot shows it and cannot be saved until it moves.
- **Scopes, metafield refresh and Flow deliveries.** Settings → Setup names any Shopify scopes the store has not granted, and the features they block, under the connected store. While storefront metafields refresh it counts jobs and products apart: "1 refresh job in progress" or "N refresh jobs queued", then how many products the newest job has queued for metafield sync and how many could not be queued. Settings → Integrations → Flow lists recent Flow trigger deliveries with a status badge; store leads can replay failed and dead-lettered ones.
- **Release source hold.** A review an import kept offline because of its status in the source app shows **Release source hold** in the review panel's History and details, where other decided reviews show Revert. It asks first, then publishes the review as its own recorded decision. The import's decision stays in the history.
- **Archway integrations are opt-in.** Integrations and sending methods that exist only inside Archway's suite, such as the Archway help desk and Archway Campaigns, show only with `STUDIO_ENABLE_ARCHWAY_INTEGRATIONS=true`. Without it, a non-Shopify store is labelled Standalone.

## Install code and disclosures, 2 January 2027

- **Widgets → Add to your store, Your own storefront.** A framework switcher offers HTML, React & Hydrogen, Next.js and Shopify Liquid. Each code block uses the `<archway-reviews>` and `<archway-star-badge>` Web Components. The block already holds the store's public key, API address, page size, color scheme and default language. HTML sets `window.ArchwayReviewsConfig` and loads `archway-reviews.js`. React and Next.js import the elements inside `useEffect`, so the component is safe to render on the server. Next.js starts with `"use client"`. Liquid relies on the Reviews Core app embed and follows `product.id` and the shopper's language. Shopify stores open on Liquid, and other stores open on HTML.
- **Browser API address.** The code uses `REVIEWS_PUBLIC_API_URL` when it is HTTPS or a localhost address, so the quickstart's `http://localhost:3000` shows at once. Without it, Studio uses `REVIEWS_API_URL` only when that is a localhost address. It never shows a private address such as `http://api:3000`. When the address or key is unknown, the card shows the `apps/admin/.env` lines to copy. Checkout and customer account guides still accept only HTTPS.
- **Interactive playground.** When the API address is a localhost one, or `STUDIO_PLAYGROUND_URL` is set, Widgets and Quick links show **Open interactive playground**. The link opens the playground with this store's API address and key. A local playground also shows the `pnpm demo:playground` command to start it.
- **Quick links.** On a store outside Shopify, Overview and Settings → Setup show a Quick links card. It has the copyable public widget key, **Add widgets to your store** and the playground. Setup always offers **Import a CSV from Judge.me, Okendo or Yotpo**. Overview shows the card while setup steps remain or the store has fewer than 10 published reviews, and offers the importer only in the second case. Shopify stores and Shopify-embedded Studio never show it, because the theme app embed carries the key.
- **Incentive disclosure.** Collect → Incentives offers three vetted FTC 16 CFR 465 styles. Standard names the reward type and Concise includes its value. Checking **Ask for a photo or video first** selects **Photo/video required**. Unchecking it restores Standard. Selecting Photo/video required checks the box, and selecting Standard or Concise clears it. The wording follows reward changes. Studio blocks enabling a program if its disclosure omits a required photo or video.
- **Disclosure previews.** The read-only **Review requests and collection form** preview shows the draft sentence. **Badge shown beside incentivized reviews** shows the fixed label "Incentivized review". Merchants choose presets without editing free text. Turning off a program keeps its saved settings and replaces any incompatible legacy wording with the vetted Photo/video required or Standard disclosure. The same fallback applies to invalid edits saved while the program is already off.
- **Sampling disclosure.** New campaign picks a **Free-product disclosure** from the four vetted FTC 16 CFR 465.5 presets (Standard, Complimentary sample, Free product (explicit), or Free product, shipping paid separately) with no free-text bypass. Two previews show the sentence for the invitation email and sample form, and the fixed badge on every review from the campaign ("Received free product in exchange for an honest review").

## Where it is in the code

| Part                 | Path                                                 |
| -------------------- | ---------------------------------------------------- |
| Frame                | `apps/admin/src/studio/ReviewsFrame.tsx`             |
| Shell chrome helpers | `apps/admin/src/studio/shell-chrome.ts`              |
| What Console knows   | `apps/admin/src/studio/console-frame.ts`             |
| Sign-in from Console | `apps/admin/src/studio/auth.ts`                      |
| Pages and addresses  | `apps/admin/src/studio/routes.ts`                    |
| Install code         | `apps/admin/src/studio/views/install.tsx`            |
| Disclosure presets   | `apps/admin/src/studio/views/disclosure-presets.tsx` |

## The design for this app

What the shared design asks of this app and not of every app. It is not a list of what exists. That is under Today.

- Reviews always needs a store.
- On a Commerce store it is drawn inside Commerce's menu, under Apps. Its own pages are tabs below the title. The frame cannot do that yet. Until it can, use the app's own menu in `AppFrame` and say so under Today. See "Apps inside Commerce" in Console's `DESIGN.md`.
- The same Studio also opens inside Shopify admin, which has its own menu. There it draws no Archway frame.

## Look at it

`pnpm start` for the API and `pnpm start:admin` for the Studio.

Change this file in the same pull request as the screens.

## Queue, checkout and reply controls

Questions opens on Waiting. When the queue is empty, See all questions clears the filters. Only an empty, unfiltered first page says "No questions yet". The navigation shows loading counts while setup refreshes and leaves stale counts out.

Drag a checkout block within its placement or focus the handle and use the up and down arrow keys. Edit opens the panel. Move up and Move down sit beside Show at checkout.

A reply with an invalid buyer address marks that field and keeps sending disabled. Post reply publishes, Send reply emails privately, and Post and email does both.

For questions limited to purchased variants, Product ID and Variant IDs stay visible with their validation errors. The reward card explains a pending or failed review check beside Issue reward. Team reply templates explain an existing draft before the first template. The checkout setup warning shows how to allow another origin.
