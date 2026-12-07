import type pg from "pg";
import { isSafeKey } from "../domain/content.ts";
import { BadCursor, createPublicReads } from "../service/public-reads.ts";

// A web-standard handler, `(Request) => Promise<Response>`, so R0's two hosts can mount it as
// they like and tests can call it without a server. It has no authentication path to a review that
// is not published: a token, a header or a key changes nothing about what a hidden id returns.
//
//   GET /v1/:publicKey/reviews/:reviewId
//   GET /v1/:publicKey/products/:productId/reviews?limit=&cursor=

/** A malformed escape is a path nobody has, so it is a 404 like any other, not a 500. */
function decode(part: string | undefined): string | undefined {
  try {
    return decodeURIComponent(part ?? "");
  } catch {
    return undefined;
  }
}

/**
 * A product id goes into the `surrogate-key` header, where a space splits the key and a newline
 * makes the response throw. Shopify ids and handles fit this set.
 */
const NOT_FOUND = JSON.stringify({ error: "not_found" });

/** One response for every kind of "no": missing, hidden, another tenant's, malformed, wrong method. */
function notFound(): Response {
  return new Response(NOT_FOUND, {
    status: 404,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    },
  });
}

function json(body: unknown, surrogateKeys: string[]): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "public, max-age=60, s-maxage=300",
      "surrogate-key": surrogateKeys.join(" "),
      "x-content-type-options": "nosniff",
    },
  });
}

export function createPublicReadHandler(deps: {
  pool: pg.Pool;
}): (request: Request) => Promise<Response> {
  const reads = createPublicReads(deps.pool);

  return async (request) => {
    if (request.method !== "GET") return notFound();
    const url = new URL(request.url);
    const parts = url.pathname.split("/").filter((part) => part !== "");
    if (parts[0] !== "v1" || parts.length < 4) return notFound();
    const publicKey = decode(parts[1]);
    if (publicKey === undefined) return notFound();
    const tenantId = await reads.tenantForKey(publicKey);
    if (!tenantId) return notFound();

    if (parts.length === 4 && parts[2] === "reviews") {
      const reviewId = decode(parts[3]);
      const review = reviewId === undefined ? null : await reads.review(tenantId, reviewId);
      if (!review) return notFound();
      // A stored id that cannot go in a header is left out. The review still answers 200.
      return json({ review }, [
        `review:${review.id}`,
        ...(review.productId && isSafeKey(review.productId) ? [`product:${review.productId}`] : []),
      ]);
    }

    if (parts.length === 5 && parts[2] === "products" && parts[4] === "reviews") {
      const productId = decode(parts[3]);
      if (productId === undefined || !isSafeKey(productId)) return notFound();
      const limit = url.searchParams.get("limit");
      const cursor = url.searchParams.get("cursor");
      try {
        const page = await reads.productPage(tenantId, productId, {
          ...(limit === null ? {} : { limit: Number.parseInt(limit, 10) || 10 }),
          ...(cursor === null ? {} : { cursor }),
        });
        return json(page, [`product:${productId}`, ...page.reviews.map((r) => `review:${r.id}`)]);
      } catch (error) {
        if (error instanceof BadCursor) {
          return new Response(JSON.stringify({ error: "bad_request" }), {
            status: 400,
            headers: {
              "content-type": "application/json; charset=utf-8",
              "cache-control": "no-store",
            },
          });
        }
        throw error;
      }
    }
    return notFound();
  };
}
