export const MAX_JSON_DEPTH = 32;
export const MAX_JSON_NODES = 10_000;
/**
 * Maximum serialized UTF-8 size of a single canonical `archway.reviews.config.v1` document.
 * Leaves wrapper headroom inside the 1 MiB backend JSON request body cap so every rollback
 * snapshot remains re-submittable, and guarantees complete diff/apply receipts (at most 6×
 * document size plus metadata) stay comfortably below `MAX_CONFIG_RESPONSE_BYTES`.
 */
export const MAX_CONFIG_DOCUMENT_BYTES = 900 * 1024;
/** Maximum serialized UTF-8 size of any config or profile HTTP response (export, diff, apply). */
export const MAX_CONFIG_RESPONSE_BYTES = 8 * 1024 * 1024;

export interface JsonStructureIssue {
  readonly path: string;
  readonly code: "STRUCTURE_LIMIT_EXCEEDED";
  readonly message: string;
}

const utf8Encoder = new TextEncoder();

export function utf8ByteLength(text: string): number {
  return utf8Encoder.encode(text).byteLength;
}

export function assertConfigDocumentWithinLimits(
  value: unknown,
  maxBytes = MAX_CONFIG_DOCUMENT_BYTES,
): { readonly ok: true } | { readonly ok: false; readonly issue: JsonStructureIssue } {
  const safe = assertSafeJsonStructure(value);
  if (!safe.ok) return safe;
  const bytes = utf8ByteLength(JSON.stringify(value));
  if (bytes > maxBytes) {
    return {
      ok: false,
      issue: {
        path: "$",
        code: "STRUCTURE_LIMIT_EXCEEDED",
        message: `Canonical configuration exceeds maximum serialized size (${maxBytes} bytes)`,
      },
    };
  }
  return { ok: true };
}

/** Walks without recursion, so a hostile document cannot overflow the stack while it is checked. */
export function assertSafeJsonStructure(
  value: unknown,
  maxDepth = MAX_JSON_DEPTH,
  maxNodes = MAX_JSON_NODES,
  maxKeyLength = Number.POSITIVE_INFINITY,
): { readonly ok: true } | { readonly ok: false; readonly issue: JsonStructureIssue } {
  let nodes = 0;
  const stack: Array<{ readonly node: unknown; readonly depth: number; readonly path: string }> = [
    { node: value, depth: 0, path: "$" },
  ];
  while (stack.length > 0) {
    const current = stack.pop()!;
    nodes += 1;
    if (nodes > maxNodes) {
      return {
        ok: false,
        issue: {
          path: current.path,
          code: "STRUCTURE_LIMIT_EXCEEDED",
          message: `JSON document exceeds maximum node count (${maxNodes})`,
        },
      };
    }
    if (current.depth > maxDepth) {
      return {
        ok: false,
        issue: {
          path: current.path,
          code: "STRUCTURE_LIMIT_EXCEEDED",
          message: `JSON document exceeds maximum nesting depth (${maxDepth})`,
        },
      };
    }
    if (Array.isArray(current.node)) {
      for (let i = current.node.length - 1; i >= 0; i--) {
        stack.push({
          node: current.node[i],
          depth: current.depth + 1,
          path: `${current.path}[${i}]`,
        });
      }
    } else if (typeof current.node === "object" && current.node !== null) {
      for (const key of Object.keys(current.node)) {
        if (key.length > maxKeyLength) {
          return {
            ok: false,
            issue: {
              path: current.path,
              code: "STRUCTURE_LIMIT_EXCEEDED",
              message: `JSON document has a field name longer than ${maxKeyLength} characters`,
            },
          };
        }
        stack.push({
          node: (current.node as Record<string, unknown>)[key],
          depth: current.depth + 1,
          path: current.path === "$" ? key : `${current.path}.${key}`,
        });
      }
    }
  }
  return { ok: true };
}
