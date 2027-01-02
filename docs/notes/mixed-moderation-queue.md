# Text and media in Needs review

The moderation queue starts with the oldest waiting text decision, then alternates text with published reviews waiting only for media approval. A review with both a pending edit and attachments appears once, as a text decision. Held imports follow other waiting text. Media-only items use the earliest matching blob date among the review's pending attachments. A missing blob does not displace a known date. The original review submission date is the fallback only when none of its pending attachments has a matching blob date. The review ID breaks ties. A rating never participates in ordering.

When one kind of work runs out, the other fills the remaining space. The admin API and MCP return at most 200 items and apply the existing response byte limits. A limit of one returns text first when available. Each refresh reads the oldest work still waiting. After decisions, refresh to bring more items into view. There is no offset, continuation token or fixed snapshot across reads. The queue does not provide arbitrary browsing of later items.

These ordering changes do not change deadlines or media approval. A text decision leaves imported photos waiting for a separate decision. Only approve a photo on a published review after verifying permission for that image.

PostgreSQL ranks at most two pages of candidates and loads review details, screening flags and attachments for the final page. The work to find those candidates can grow with the backlog. PostgreSQL groups pending attachments across the whole tenant before applying the media limit. Finding them can also require scanning settled history. The response cap does not bound that scan or the aggregation.

## Local verification

Run in an isolated checkout with the repository's disposable PostgreSQL 18 test server.

```sh
env -u TEST_DATABASE_URL REVIEWS_MIXED_QUEUE_BENCHMARK=1 pnpm exec vitest run --maxWorkers=1 --silent=false test/store/mixed-moderation-queue.test.ts
```

The regression suite exercises 201 waiting reviews, a larger text backlog, an edit with media, tenant isolation, smaller request limits and refill after a media decision. PostgreSQL query plans for 10,000 synthetic reviews check the work before and after an explicit statistics update. The guard includes rows rejected by joins and filters, so a small response cannot conceal a repeated full scan.

The optional benchmark runs 100 sequential requests per size after two warmups. Each fixture has 5% waiting text, 15% waiting media and 80% published history. The in-process handler measures from request construction through response parsing with a synthetic moderator and the restricted application database role. Every sample checks order, count and the absence of rating and storage fields. Node CPU and process peak RSS exclude the database server. Browser rendering, network transit, real identity checks and concurrent writers are outside this measurement.

## Historical media workload

Use the separate opt-in test to measure how settled media, rejected edits and a large active backlog affect the same queue. Ordinary test runs exercise these phases with 101 historical reviews.

```sh
env -u TEST_DATABASE_URL REVIEWS_MIXED_QUEUE_HISTORY=1 pnpm exec vitest run --maxWorkers=1 --silent=false test/store/mixed-moderation-queue.test.ts -t 'separates 100001 historical photos'
```

The large fixture starts with 200 text decisions, 201 media decisions and 100,001 published historical reviews in one tenant. It measures the initial queue, adds one settled photo to each historical review, adds 10,001 rejected edits and finally adds one pending photo per historical review. Each stage retains the preceding data. The final batch has earlier upload timestamps than the original 201 photos, so it must displace them while preserving the published text on reviews with rejected edits.

Each stage checks the first 200 results against the fixture's expected order. Logs include the PostgreSQL version and role, query plan work and buffers after updating planner statistics, and five sequential service read times for the large fixture. These are service timings without HTTP or browser work. Five samples cannot characterize tail latency.
