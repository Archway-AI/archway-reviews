import { isObject } from "./support.ts";

export interface PlanSummary {
  readonly executionMs: number;
  readonly planningMs: number;
  readonly sharedHitBlocks: number;
  readonly sharedReadBlocks: number;
  readonly rootRows: number;
  readonly seqScans: readonly string[];
  readonly executedSeqScans: readonly string[];
  readonly indexesUsed: readonly string[];
  readonly text: string;
}

type PlanNode = Record<string, unknown>;

const num = (value: unknown) => (typeof value === "number" ? value : 0);
const str = (value: unknown) => (typeof value === "string" ? value : "");

function children(node: PlanNode): PlanNode[] {
  return Array.isArray(node.Plans) ? node.Plans.filter(isObject) : [];
}

export function* planNodes(node: PlanNode): Generator<PlanNode> {
  yield node;
  for (const child of children(node)) yield* planNodes(child);
}

function describeNode(node: PlanNode): string {
  const type = str(node["Node Type"]);
  const index = str(node["Index Name"]);
  const relation = str(node["Relation Name"]);
  const alias = str(node.Alias);
  const target = [
    index ? `using ${index}` : "",
    relation ? `on ${relation}${alias && alias !== relation ? ` ${alias}` : ""}` : "",
  ]
    .filter(Boolean)
    .join(" ");
  const neverRun = num(node["Actual Loops"]) === 0;
  const actual = neverRun
    ? "never executed"
    : `rows=${num(node["Actual Rows"])} loops=${num(node["Actual Loops"])} time=${num(node["Actual Total Time"]).toFixed(3)}ms`;
  const buffers = `hit=${num(node["Shared Hit Blocks"])} read=${num(node["Shared Read Blocks"])}`;
  const heapFetches =
    node["Heap Fetches"] === undefined ? "" : ` heap_fetches=${num(node["Heap Fetches"])}`;
  const label = str(node["Subplan Name"]);
  return `${label ? `[${label}] ` : ""}${type}${target ? ` ${target}` : ""} (${actual}; ${buffers}${heapFetches})`;
}

function renderNode(node: PlanNode, depth: number, lines: string[]): void {
  lines.push(`${"  ".repeat(depth)}${depth === 0 ? "" : "-> "}${describeNode(node)}`);
  for (const child of children(node)) renderNode(child, depth + 1, lines);
}

export function summarizePlan(explainJson: unknown, guardedRelations: readonly string[]) {
  const top = Array.isArray(explainJson) ? explainJson[0] : explainJson;
  if (!isObject(top) || !isObject(top.Plan)) throw new TypeError("Unexpected EXPLAIN output");
  const root = top.Plan;
  const seqScans: string[] = [];
  const executedSeqScans: string[] = [];
  const indexes = new Set<string>();
  for (const node of planNodes(root)) {
    const relation = str(node["Relation Name"]);
    if (node["Node Type"] === "Seq Scan" && guardedRelations.includes(relation)) {
      seqScans.push(relation);
      if (num(node["Actual Loops"]) > 0) executedSeqScans.push(relation);
    }
    const index = str(node["Index Name"]);
    if (index && num(node["Actual Loops"]) > 0) indexes.add(index);
  }
  const lines: string[] = [];
  renderNode(root, 0, lines);
  return {
    executionMs: num(top["Execution Time"]),
    planningMs: num(top["Planning Time"]),
    sharedHitBlocks: num(root["Shared Hit Blocks"]),
    sharedReadBlocks: num(root["Shared Read Blocks"]),
    rootRows: num(root["Actual Rows"]),
    seqScans,
    executedSeqScans,
    indexesUsed: [...indexes].toSorted(),
    text: lines.join("\n"),
  } satisfies PlanSummary;
}
