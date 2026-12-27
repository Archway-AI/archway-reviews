export declare const DEFAULT_ROOT: string;
export declare const DEFAULT_BASELINE_PATH: string;
export declare const REPOSITORY_NAME: string;
export declare const IMPL_DIRS: readonly string[];
export declare const IMPL_ROOT_FILES: ReadonlySet<string>;
export declare const ALLOWED_INFRA_HELPERS: ReadonlyMap<string, string>;
export declare const SKIP_PATH_PREFIXES: readonly string[];
export declare const ESTATE_AUDIT_INLINE_RE: RegExp;

export interface SourceGrepScanSummary {
  totalTestFilesScanned: number;
  totalHelperFilesScanned: number;
  allowedInfraHelpers: string[];
  testFilesWithFsRead: number;
  estateAuditInlineFiles: number;
  estateAuditInlineImplFiles: number;
  brittleImplementationGrepFiles: number;
  brittleImplementationGrepLeads: number;
  implementationGrepOnlyLeads: number;
  unresolvedReadLeads: number;
  legitimateArtifactContractFiles: number;
  legitimateArtifactContractLeads: number;
}

export interface SourceGrepFileEntry {
  count: number;
  targets: string[];
  inEstateAuditInline?: boolean;
}

export interface SourceGrepLead {
  filePath: string;
  lineNumber: number;
  targetSourceFile: string;
  assertedInvariant: string;
  classification:
    "brittle-implementation-grep" | "unresolved-read" | "legitimate-artifact-contract";
  replacementCategory: string;
  inEstateAuditInline: boolean;
}

export interface SourceGrepScanResult {
  summary: SourceGrepScanSummary;
  files: Record<string, SourceGrepFileEntry>;
  leads: SourceGrepLead[];
}

export interface SourceGrepBaseline {
  schemaVersion: number;
  repository?: string;
  description?: string;
  maxTotalFiles: number;
  maxTotalLeads: number;
  maxEstateAuditInlineFiles: number;
  files?: Record<string, { count: number; targets: string[] }>;
  grandfatheredFiles?: Record<string, { count: number; targets: string[] }>;
}

export interface SourceGrepScanOverrides {
  ts?: unknown;
  implDirs?: readonly string[];
  implRootFiles?: ReadonlySet<string>;
  allowedInfraHelpers?: ReadonlyMap<string, string>;
  skipPathPrefixes?: readonly string[];
}

export interface RatchetEvaluation {
  ok: boolean;
  violations: string[];
  tightenable: string[];
}

export declare function loadTypeScript(repoRoot?: string): unknown;
export declare function scanRepository(
  rootDir?: string,
  overrides?: SourceGrepScanOverrides,
): SourceGrepScanResult;
export declare function parseBaselineJson(raw: string, label?: string): SourceGrepBaseline;
export declare function loadBaseline(
  baselinePath: string,
  options?: { rejectSymlink?: boolean },
): SourceGrepBaseline;
export declare function buildBaselineFromScan(
  scan: SourceGrepScanResult,
  keyName?: "files" | "grandfatheredFiles",
): SourceGrepBaseline;
export declare function validateBaselineIntegrity(baseline: unknown, label?: string): string[];
export declare function compareBaselines(
  currentBaseline: SourceGrepBaseline,
  trustedBaseBaseline: SourceGrepBaseline,
): string[];
export declare const compareBaselinesMonotonic: typeof compareBaselines;
export declare function evaluateRatchet(
  scan: SourceGrepScanResult,
  baseline: SourceGrepBaseline,
  opts?: { trustedBaseBaseline?: SourceGrepBaseline | null },
): RatchetEvaluation;
