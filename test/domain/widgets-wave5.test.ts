import { describe, expect, it } from "vitest";
import {
  buildProductQaJsonLd,
  renderAiSummaryHtml,
  renderAttributeRollupsHtml,
  renderProductQaHtml,
  renderReviewListHtml,
  renderReviewsListHtml,
  type WidgetQaItem,
  type WidgetReviewItem,
} from "../../packages/reviews-widgets/src/index.ts";

const injection = '</script><script>alert("example")</script>';
const media = { id: "m1", kind: "video", width: null, height: null };
const review: WidgetReviewItem = {
  id: "r1",
  subjectKind: "product",
  productId: "p1",
  rating: 3,
  title: null,
  body: "A sturdy mug.",
  authorName: "Sam",
  verifiedBuyer: true,
  insiderLabel: null,
  incentiveDisclosed: false,
  language: "en",
  submittedAt: "2026-12-01T10:00:00.000Z",
  replies: [],
  media: [],
};

describe("review media", () => {
  it("offers HLS first and the original video second, and ignores playback for images", () => {
    const html = renderReviewListHtml([
      {
        ...review,
        media: [
          {
            ...media,
            playbackUrl: "https://video.example.com/ready.m3u8?a=1&b=2",
            url: "/raw.mp4?a=3&b=4",
          },
          { ...media, playbackUrl: "javascript:alert(1)", url: "/fallback.mp4" },
          { ...media, playbackUrl: "/only.m3u8", url: "//unsafe.example.com/video" },
          { ...media, kind: "image", playbackUrl: "/ignore.mp4", url: "/original.jpg" },
        ],
      },
    ]);
    expect(html).toContain(
      '<video controls preload="metadata" playsinline><source src="https://video.example.com/ready.m3u8?a=1&amp;b=2" type="application/vnd.apple.mpegurl"><source src="/raw.mp4?a=3&amp;b=4" type="video/mp4"></video>',
    );
    expect(html).toContain('playsinline><source src="/fallback.mp4" type="video/mp4"></video>');
    expect(html).toContain(
      'playsinline><source src="/only.m3u8" type="application/vnd.apple.mpegurl"></video>',
    );
    expect(html).toContain('src="/original.jpg"');
    expect(html).not.toMatch(/unsafe\.example|ignore\.mp4|javascript:/);
  });

  it("emits one HLS source when the processed video's url is its playback URL", () => {
    const hls = "https://video.example.com/ready.m3u8";
    const html = renderReviewListHtml([
      { ...review, media: [{ ...media, playbackUrl: hls, url: hls }] },
    ]);
    expect(html).toContain(
      `<video controls preload="metadata" playsinline><source src="${hls}" type="application/vnd.apple.mpegurl"></video>`,
    );
    expect(html.match(/<source /g)).toHaveLength(1);
  });

  it("adds the MP4 rendition after HLS so browsers without HLS still play it", () => {
    const hls = "https://video.example.com/ready.m3u8";
    const html = renderReviewListHtml([
      {
        ...review,
        media: [
          { ...media, playbackUrl: hls, url: hls, mp4Url: "https://video.example.com/ready.mp4" },
        ],
      },
    ]);
    expect(html).toContain(
      `playsinline><source src="${hls}" type="application/vnd.apple.mpegurl"><source src="https://video.example.com/ready.mp4" type="video/mp4"></video>`,
    );
  });

  it("escapes video, poster and image URLs", () => {
    const html = renderReviewsListHtml([
      {
        ...review,
        media: [
          {
            ...media,
            url: 'https://example.com/mug.mp4?x="&y=2',
            posterUrl: '/preview" onerror="bad',
          },
          { ...media, kind: "image", url: "/mug<1>.jpg" },
        ],
      },
    ]);
    expect(html).toContain(
      '<video controls preload="metadata" playsinline poster="/preview&quot; onerror=&quot;bad"><source src="https://example.com/mug.mp4?x=&quot;&amp;y=2" type="video/mp4"></video>',
    );
    expect(html).toContain('<img loading="lazy" src="/mug&lt;1&gt;.jpg"');
  });

  it.each([
    "javascript:alert(1)",
    "data:image/png,abc",
    "http://example.com",
    "//example.com",
    "/\\example.com",
    "/\n/example.com",
    null,
  ])("refuses unsafe or absent URL %j", (url) => {
    const html = renderReviewListHtml([
      {
        ...review,
        media: [
          { ...media, url },
          { ...media, kind: "image", url },
          { ...media, url: "/mug.mp4", posterUrl: url },
        ],
      },
    ]);
    expect(html.match(/<video /g)).toHaveLength(1);
    expect(html).toContain('src="/mug.mp4"');
    expect(html).not.toMatch(/<img| poster=/);
  });
});

it("shows both sides of the summary with the actual review count and rating range", () => {
  const html = renderAiSummaryHtml({
    summaryText: "Sturdy & small",
    sourceReviewCount: 37,
    minRatingSeen: 1,
    maxRatingSeen: 5,
    positiveThemes: ["Sturdy <handle>"],
    criticalThemes: ["Too small " + injection],
  });
  expect(html).toContain("37 reviews · 1–5★");
  expect(html).toContain("Sturdy &amp; small");
  expect(html).toContain("Sturdy &lt;handle&gt;");
  expect(html).toContain("Too small &lt;/script&gt;");
  expect(html).not.toContain("<script>");
});

it("shows buyer response counts and only draws a scale for numeric attributes", () => {
  const html = renderAttributeRollupsHtml([
    {
      attributeKey: 'fit"',
      label: "Fit & size",
      totalResponses: 9,
      averageScale: 3.5,
      valueCounts: [{ value: "Small <1>", count: 9 }],
    },
    {
      attributeKey: "color",
      label: "Color",
      totalResponses: 2,
      averageScale: null,
      valueCounts: [{ value: "Red", count: 2 }],
    },
  ]);
  expect(html).toContain("tabular-nums");
  expect(html).toContain('data-attribute="fit&quot;"');
  expect(html).toContain("Fit &amp; size (9)");
  expect(html).toContain("Small &lt;1&gt; · 9");
  expect(html).toContain("Red · 2");
  expect(html.match(/<meter /g)).toHaveLength(1);
  expect(html).toContain('min="1" max="5" value="3.5"');
});

const question: WidgetQaItem = {
  id: 'q"1',
  state: "published",
  body: "Microwave safe? " + injection,
  authorDisplayName: "<Sam>",
  answers: [
    { authorKind: "merchant", authorDisplayName: "Northwind Ceramics", body: "Yes. " + injection },
    { authorKind: "verified_buyer", authorDisplayName: "A & B", body: "Works well." },
  ],
};
const unanswered: WidgetQaItem = { ...question, id: "q2", body: "What size?", answers: [] };
const questions: WidgetQaItem[] = [
  { ...question, body: "Pending", state: "pending" },
  question,
  unanswered,
  { ...question, body: "Hidden", state: "hidden" },
];

it("renders only published Q&A with escaped content and answer attribution", () => {
  const html = renderProductQaHtml(questions);
  expect(html).not.toMatch(/Pending|Hidden|<script>/);
  expect(html).toContain("What size?");
  expect(html).toContain('id="question-q&quot;1"');
  expect(html).toContain("&lt;Sam&gt;");
  expect(html).toContain("A &amp; B");
  expect(html).toContain("Merchant");
  expect(html).toContain("Verified Buyer");
  expect(html).toContain("Yes. &lt;/script&gt;");
});

it("emits script-safe FAQPage JSON only for answered published questions", () => {
  expect(buildProductQaJsonLd([unanswered])).toBe("");
  const json = buildProductQaJsonLd(questions);
  expect(json).not.toContain("<");
  expect(JSON.parse(json)).toEqual({
    "@context": "https://schema.org",
    "@type": "FAQPage",
    mainEntity: [
      {
        "@type": "Question",
        name: "Microwave safe? " + injection,
        // One accepted answer object, never a list (Google rejects an array here).
        answerCount: 2,
        acceptedAnswer: { "@type": "Answer", text: "Yes. " + injection },
      },
    ],
  });
});
