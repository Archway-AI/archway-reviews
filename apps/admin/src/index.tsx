import {
  ArchwayAppShell,
  ArchwayMark,
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
  Separator,
  type ArchwayShellNavItem,
} from "@archwayai/ui";
import type { ExperimentLiftReport } from "../../../src/domain/cro-stats.ts";
import { REJECTION_REASONS } from "../../../src/domain/reasons.ts";
import type { ProfileChange } from "../../../src/domain/reviews-profile.ts";
import type { ModerationItem } from "../../../src/domain/views.ts";
import type { ImportReport } from "../../../src/service/importers.ts";

export type AdminSectionId = "moderation" | "requests" | "cro" | "importers" | "profile";

/**
 * FTC 16 CFR 465 Rating-Blind Moderation Queue.
 * Takes `ModerationItem[]` (which structurally omits `rating` by type) so moderators decide
 * strictly on review text and screening flags against closed 16 CFR 465.7(b) reasons.
 */
export function BlindModerationQueuePanel(props: {
  readonly items: readonly ModerationItem[];
  readonly onPublish?: (reviewId: string, revisionN: number) => void;
  readonly onReject?: (reviewId: string, revisionN: number, reason: string) => void;
}) {
  return (
    <Card>
      <CardHeader>
        <div className="flex items-center justify-between gap-2">
          <div>
            <CardTitle>Blind Moderation Queue</CardTitle>
            <CardDescription>
              FTC 16 CFR 465 rating-blind queue — ratings remain hidden until a decision is
              recorded.
            </CardDescription>
          </div>
          <Badge tone="accent">{props.items.length} pending</Badge>
        </div>
      </CardHeader>
      <CardContent className="space-y-4">
        {props.items.length === 0 ? (
          <p className="text-sm opacity-75">Queue clear — no pending reviews or edits.</p>
        ) : (
          props.items.map((item) => (
            <div key={item.review.id} className="rounded-md border p-4 space-y-2">
              <div className="flex items-center justify-between gap-2">
                <span className="font-medium">
                  {item.review.authorDisplayName ?? "Anonymous"} · rev {item.review.pending.n}
                </span>
                <Badge tone={item.review.pending.screening === "flagged" ? "warn" : "ok"}>
                  {item.review.pending.screening}
                </Badge>
              </div>
              {item.review.pending.title ? (
                <h4 className="font-semibold text-sm">{item.review.pending.title}</h4>
              ) : null}
              <p className="text-sm">{item.review.pending.body}</p>
              {item.review.pending.flags.length > 0 ? (
                <div className="flex flex-wrap gap-1">
                  {item.review.pending.flags.map((f) => (
                    <Badge key={f.id} tone="warn">
                      {f.check}: {f.status}
                    </Badge>
                  ))}
                </div>
              ) : null}
              <div className="flex flex-wrap items-center gap-2 pt-2">
                <Button
                  size="sm"
                  variant="primary"
                  onClick={() => props.onPublish?.(item.review.id, item.review.pending.n)}
                >
                  Publish
                </Button>
                {REJECTION_REASONS.slice(0, 3).map((reason) => (
                  <Button
                    key={reason}
                    size="sm"
                    variant="secondary"
                    onClick={() => props.onReject?.(item.review.id, item.review.pending.n, reason)}
                  >
                    Reject: {reason}
                  </Button>
                ))}
              </div>
            </div>
          ))
        )}
      </CardContent>
    </Card>
  );
}

/** Review Request Health Card showing counts by state and exit reason (DESIGN-reviews.md §4.4). */
export function RequestHealthCard(props: {
  readonly byState: Readonly<Record<string, number>>;
  readonly byExitReason: Readonly<Record<string, number>>;
}) {
  const states = Object.entries(props.byState).toSorted(([a], [b]) => a.localeCompare(b));
  const exits = Object.entries(props.byExitReason).toSorted(([a], [b]) => a.localeCompare(b));

  return (
    <Card>
      <CardHeader>
        <CardTitle>Request Health</CardTitle>
        <CardDescription>
          Post-delivery review requests, reminders, and exit reasons across Shopify &amp; Archway
          Commerce.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
          {states.map(([state, count]) => (
            <div key={state} className="rounded-md border p-3">
              <div className="text-xs uppercase opacity-70">{state}</div>
              <div className="text-2xl font-semibold">{count}</div>
            </div>
          ))}
        </div>
        <Separator />
        <div>
          <h4 className="text-xs font-semibold uppercase opacity-75 mb-2">Exit Reasons</h4>
          <div className="flex flex-wrap gap-2">
            {exits.length === 0 ? (
              <span className="text-sm opacity-70">No suppressed or exited requests yet.</span>
            ) : (
              exits.map(([reason, count]) => (
                <Badge key={reason} tone="neutral">
                  {reason}: {count}
                </Badge>
              ))
            )}
          </div>
        </div>
      </CardContent>
    </Card>
  );
}

function fmtPct(value: number | null): string {
  if (value === null) return "—";
  const sign = value > 0 ? "+" : "";
  return `${sign}${(value * 100).toFixed(1)}%`;
}

function fmtUsd(cents: number): string {
  return `$${(cents / 100).toFixed(2)}`;
}

/** Checkout CRO Experiments & Server-Truthful Lift Dashboard (Unit R3). */
export function CheckoutCroLiftDashboard(props: {
  readonly report: ExperimentLiftReport;
  readonly onRefreshRollups?: () => void;
}) {
  return (
    <Card>
      <CardHeader>
        <div className="flex items-center justify-between gap-2">
          <div>
            <CardTitle>Checkout CRO Lift · {props.report.experimentId}</CardTitle>
            <CardDescription>
              Server-truthful attribution from orders/create · Control:{" "}
              {props.report.controlVariantKey ?? "none"}
            </CardDescription>
          </div>
          {props.onRefreshRollups ? (
            <Button size="sm" variant="secondary" onClick={props.onRefreshRollups}>
              Refresh Rollups
            </Button>
          ) : null}
        </div>
      </CardHeader>
      <CardContent>
        <table className="w-full text-left text-sm">
          <thead>
            <tr className="border-b">
              <th className="py-2">Variant</th>
              <th className="py-2">Sessions</th>
              <th className="py-2">Orders</th>
              <th className="py-2">Completion</th>
              <th className="py-2">RPS</th>
              <th className="py-2">AOV</th>
              <th className="py-2">Lift vs Control</th>
              <th className="py-2">Significance</th>
            </tr>
          </thead>
          <tbody>
            {props.report.variants.map((v) => (
              <tr key={v.variantKey} className="border-b last:border-0">
                <td className="py-2 font-medium">{v.variantKey}</td>
                <td className="py-2">{v.sessions.toLocaleString("en-US")}</td>
                <td className="py-2">{v.orders.toLocaleString("en-US")}</td>
                <td className="py-2">{(v.completionRate * 100).toFixed(1)}%</td>
                <td className="py-2">{fmtUsd(v.revenuePerSessionCents)}</td>
                <td className="py-2">{fmtUsd(v.aovCents)}</td>
                <td className="py-2">
                  {v.liftVsControl
                    ? `${fmtPct(v.liftVsControl.completionRateRelative)} CR · ${fmtPct(v.liftVsControl.rpsRelative)} RPS`
                    : "Baseline"}
                </td>
                <td className="py-2">
                  {v.liftVsControl ? (
                    <Badge tone={v.liftVsControl.isStatisticallySignificant ? "ok" : "neutral"}>
                      {v.liftVsControl.isStatisticallySignificant
                        ? `Significant (P=${(v.liftVsControl.bayesianProbToBeatControl * 100).toFixed(1)}%)`
                        : `Collecting (P=${(v.liftVsControl.bayesianProbToBeatControl * 100).toFixed(1)}%)`}
                    </Badge>
                  ) : (
                    <Badge tone="neutral">Control</Badge>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </CardContent>
    </Card>
  );
}

/** Importer Report Panel for Judge.me, Okendo & Trustpilot CSV/API batches (Unit R4). */
export function ImporterReportPanel(props: { readonly report: ImportReport }) {
  const { counts } = props.report;
  return (
    <Card>
      <CardHeader>
        <div className="flex items-center justify-between gap-2">
          <div>
            <CardTitle>Import Batch · {props.report.source}</CardTitle>
            <CardDescription>
              Idempotent derived-key import with erasure tombstone &amp; SSRF media guards.
            </CardDescription>
          </div>
          <Badge tone="ok">{counts.created} created</Badge>
        </div>
      </CardHeader>
      <CardContent className="grid grid-cols-2 gap-3 sm:grid-cols-4 text-sm">
        <div>Total rows: {counts.total}</div>
        <div>Published: {counts.publishedOnImport}</div>
        <div>Queued blind: {counts.queuedForModeration}</div>
        <div>Merged: {counts.merged}</div>
        <div>Remoderation: {counts.remoderationOpened}</div>
        <div>Tombstone skipped: {counts.tombstoneSkipped}</div>
        <div>Unmapped: {counts.unmapped}</div>
        <div>Rejected SSRF URLs: {props.report.rejectedMediaUrls.length}</div>
      </CardContent>
    </Card>
  );
}

/** Config-as-Code `reviews-profile.json` Diff & Governed Apply Panel (Unit R1/R5). */
export function ProfileConfigDiffPanel(props: {
  readonly baseVersion: number;
  readonly planHash: string;
  readonly changes: readonly ProfileChange[];
  readonly onApply?: () => void;
}) {
  return (
    <Card>
      <CardHeader>
        <div className="flex items-center justify-between gap-2">
          <div>
            <CardTitle>Config-as-Code · reviews-profile.json</CardTitle>
            <CardDescription>
              Base version v{props.baseVersion} · Plan hash {props.planHash.slice(0, 12)}
            </CardDescription>
          </div>
          <Badge tone={props.changes.length > 0 ? "accent" : "ok"}>
            {props.changes.length} changes
          </Badge>
        </div>
      </CardHeader>
      <CardContent className="space-y-2">
        {props.changes.length === 0 ? (
          <p className="text-sm opacity-75">No drift — live configuration matches profile.</p>
        ) : (
          props.changes.map((c) => (
            <div key={c.path} className="rounded border p-2 text-xs font-mono">
              <strong>{c.op.toUpperCase()}</strong> {c.path}: {JSON.stringify(c.before)} -&gt;{" "}
              {JSON.stringify(c.after)}
            </div>
          ))
        )}
      </CardContent>
      <CardFooter>
        <Button
          variant="primary"
          size="sm"
          disabled={props.changes.length === 0}
          onClick={props.onApply}
        >
          Approve &amp; Apply Profile
        </Button>
      </CardFooter>
    </Card>
  );
}

/** Complete Archway Reviews Admin Shell built on `@archwayai/ui` v3 primitives. */
export function ReviewsAdminApp(props: {
  readonly activeSection: AdminSectionId;
  readonly queueItems: readonly ModerationItem[];
  readonly requestHealth?: {
    readonly byState: Readonly<Record<string, number>>;
    readonly byExitReason: Readonly<Record<string, number>>;
  };
  readonly croReport?: ExperimentLiftReport;
  readonly importReport?: ImportReport;
  readonly profilePlan?: {
    readonly baseVersion: number;
    readonly planHash: string;
    readonly changes: readonly ProfileChange[];
  };
}) {
  const nav: readonly ArchwayShellNavItem[] = [
    {
      id: "moderation",
      label: "Moderation Queue",
      href: "#moderation",
      count: props.queueItems.length,
    },
    { id: "requests", label: "Request Health", href: "#requests" },
    { id: "cro", label: "Checkout CRO", href: "#cro" },
    { id: "importers", label: "Importers", href: "#importers" },
    { id: "profile", label: "reviews-profile.json", href: "#profile" },
  ];

  return (
    <ArchwayAppShell
      productName="Archway Reviews"
      productMark={<ArchwayMark />}
      nav={nav}
      activeId={props.activeSection}
    >
      <div className="space-y-6 p-6">
        <BlindModerationQueuePanel items={props.queueItems} />
        {props.requestHealth ? (
          <RequestHealthCard
            byState={props.requestHealth.byState}
            byExitReason={props.requestHealth.byExitReason}
          />
        ) : null}
        {props.croReport ? <CheckoutCroLiftDashboard report={props.croReport} /> : null}
        {props.importReport ? <ImporterReportPanel report={props.importReport} /> : null}
        {props.profilePlan ? (
          <ProfileConfigDiffPanel
            baseVersion={props.profilePlan.baseVersion}
            planHash={props.profilePlan.planHash}
            changes={props.profilePlan.changes}
          />
        ) : null}
      </div>
    </ArchwayAppShell>
  );
}
