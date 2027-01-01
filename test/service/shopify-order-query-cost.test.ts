// Shopify refuses an Admin GraphQL query whose requested cost exceeds 1000 points. The cost is
// known before the query runs: an object costs 1, a scalar 0, and a connection or list sized by
// `first` costs 2 plus `first` times the cost of one of its items.
import { describe, expect, it } from "vitest";
import {
  BACKFILL_ORDERS_QUERY,
  BACKFILL_PAGE_SIZE,
  VERIFY_ORDERS_QUERY,
} from "../../src/service/historical-order-backfill.ts";

interface Field {
  readonly name: string;
  readonly first: number | null;
  readonly children: readonly Field[] | null;
}

function parse(query: string, variables: Record<string, number>): readonly Field[] {
  const tokens: string[] = query.match(/"(?:[^"\\]|\\.)*"|\$?[A-Za-z_]\w*|\d+|[{}():!,[\]]/g) ?? [];
  let at = tokens.indexOf("{");
  const next = () => tokens[at++]!;

  function args(): number | null {
    let first: number | null = null;
    while (tokens[at] !== ")") {
      const name = next();
      if (tokens[at] !== ":") continue;
      next();
      const value = next();
      if (name === "first" || name === "last") {
        first = value.startsWith("$") ? variables[value.slice(1)]! : Number(value);
      }
    }
    next();
    return first;
  }

  function selection(): Field[] {
    next();
    const fields: Field[] = [];
    while (tokens[at] !== "}") {
      const name = next();
      const first = tokens[at] === "(" ? (next(), args()) : null;
      fields.push({ name, first, children: tokens[at] === "{" ? selection() : null });
    }
    next();
    return fields;
  }

  return selection();
}

function cost(fields: readonly Field[]): number {
  let total = 0;
  for (const field of fields) {
    if (!field.children) continue;
    if (field.first === null) {
      total += 1 + cost(field.children);
      continue;
    }
    // A connection sizes its `nodes`/`edges`; a sized list (no `nodes`) sizes itself.
    const items = field.children.filter((c) => c.name === "nodes" || c.name === "edges");
    const once = field.children.filter((c) => !items.includes(c));
    const perItem = items.length
      ? cost(
          items
            .flatMap((c) => c.children ?? [])
            .flatMap((c) => (c.name === "node" ? (c.children ?? []) : [c])),
        )
      : cost(field.children);
    total += 2 + field.first * (1 + perItem) + (items.length ? cost(once) : 0);
  }
  return total;
}

describe("Shopify order query cost", () => {
  it("counts a nested connection the way Shopify documents it", () => {
    const query = `{ products(first: 10) { nodes { title variants(first: 5) { nodes { id } } } } }`;
    // products: 2 + 10 × (1 + variants (2 + 5 × 1)) = 82.
    expect(cost(parse(query, {}))).toBe(82);
  });

  it("keeps a backfill page under Shopify's 1000-point limit", () => {
    const requested = cost(parse(BACKFILL_ORDERS_QUERY, { first: BACKFILL_PAGE_SIZE }));
    expect(requested).toBeGreaterThan(BACKFILL_PAGE_SIZE);
    expect(requested).toBeLessThan(1000);
    // The page size is the largest that fits: one more order would be refused.
    expect(cost(parse(BACKFILL_ORDERS_QUERY, { first: BACKFILL_PAGE_SIZE + 1 }))).toBeGreaterThan(
      1000,
    );
  });

  it("keeps the buyer verification query under Shopify's 1000-point limit", () => {
    const requested = cost(parse(VERIFY_ORDERS_QUERY, {}));
    expect(requested).toBeGreaterThan(10);
    expect(requested).toBeLessThan(1000);
  });
});
