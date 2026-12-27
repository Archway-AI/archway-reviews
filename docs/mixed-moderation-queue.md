# Text and media in Needs review

The moderation queue starts with the oldest waiting text decision, then alternates text with published reviews waiting only for media approval. A review with both a pending edit and attachments appears once, as a text decision. Held imports follow other waiting text. Media-only items use the earliest pending upload time, with the review date as a fallback for an attachment without a matching blob. The review ID breaks ties. A rating never participates in ordering.

When one kind of work runs out, the other fills the remaining space. The admin API and MCP return at most 200 items and apply the existing response byte limits. A limit of one returns text first when available. Each refresh reads the oldest work still waiting. After decisions, refresh to bring more items into view. There is no offset, continuation token or fixed snapshot across reads. The queue does not provide arbitrary browsing of later items.

These ordering changes do not change deadlines or media approval. A text decision leaves imported photos waiting for a separate decision. Only approve a photo on a published review after verifying permission for that image.

## Local verification

Run in an isolated checkout with the repository's disposable PostgreSQL 18 test server.

```sh
env -u TEST_DATABASE_URL REVIEWS_MIXED_QUEUE_BENCHMARK=1 pnpm exec vitest run --maxWorkers=1 --silent=false test/store/mixed-moderation-queue.test.ts
```

The regression suite exercises 201 waiting reviews, a larger text backlog, an edit with media, tenant isolation, smaller request limits and refill after a media decision. PostgreSQL query plans for 10,000 synthetic reviews check the work before and after an explicit statistics update. The guard includes rows rejected by joins and filters, so a small response cannot conceal a repeated full scan.

The optional benchmark runs 100 sequential requests per size after two warmups. Each fixture has 5% waiting text, 15% waiting media and 80% published history. The in-process handler measures from request construction through response parsing with a synthetic moderator and the restricted application database role. Every sample checks order, count and the absence of rating and storage fields. Node CPU and process peak RSS exclude the database server. Browser rendering, network transit, real identity checks and concurrent writers are outside this measurement.
