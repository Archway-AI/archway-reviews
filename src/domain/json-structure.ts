export const MAX_JSON_DEPTH = 32;
export const MAX_JSON_NODES = 10_000;

export interface JsonStructureIssue {
  readonly path: string;
  readonly code: "STRUCTURE_LIMIT_EXCEEDED";
  readonly message: string;
}

/** Walks without recursion, so a hostile document cannot overflow the stack while it is checked. */
export function assertSafeJsonStructure(
  value: unknown,
  maxDepth = MAX_JSON_DEPTH,
  maxNodes = MAX_JSON_NODES,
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
