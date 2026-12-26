// Test helper: a fetch wrapper that makes cursor pages overlap, as a server can when a review
// lands between two requests. Every page after the first repeats the first review of page one.

export function overlapping(inner: typeof fetch): typeof fetch {
  let first: unknown;
  return async (input, init) => {
    const res = await inner(input, init);
    const url = String(input);
    if ((init?.method ?? "GET") !== "GET" || !/\/reviews\?/.test(url)) return res;
    const body = (await res.clone().json()) as { reviews: unknown[] };
    if (!url.includes("cursor=")) {
      first = body.reviews[0] ?? first;
      return res;
    }
    return new Response(JSON.stringify({ ...body, reviews: [first, ...body.reviews] }), {
      status: 200,
    });
  };
}
