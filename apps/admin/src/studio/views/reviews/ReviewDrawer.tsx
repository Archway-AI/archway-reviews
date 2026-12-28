import {
  Badge,
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@archwayai/ui";
import { FollowUpPanel } from "./FollowUpPanel.tsx";
import { FitPanel } from "./FitPanel.tsx";
import { ReviewFeature } from "./ReviewFeature.tsx";
import { useRef, useState } from "react";
import type { AdminIncentiveIssueResult } from "../../../client.ts";
import {
  canMutate,
  type MetaWriteOutcome,
  useAction,
  useStudio,
  useTenant,
} from "../../runtime.tsx";
import { Mono, RatingStars, SectionCard, useShellDisplay, useStoreTime } from "../../ui.tsx";
import {
  AffiliationForm,
  AttributesEditor,
  AuditTimeline,
  type DecidedItem,
  type MetadataFetchGen,
  type MetadataHold,
  ReplyComposer,
  TranslateReview,
} from "./DrawerSections.tsx";
import {
  type DecisionHold,
  EvidenceDialog,
  type EvidenceSubmission,
  HoldNotice,
} from "./EvidenceDialog.tsx";
import { REVIEW_STATE_LABELS, REVIEW_STATE_TONES } from "./ReviewCard.tsx";
import { productLabel, visibleTitle } from "./product.ts";

const COUPON_REFUSALS = {
  program_disabled: "Incentive coupons are turned off. Turn them on under Collect first.",
  order_inactive: "Check that the order is active and still belongs to this reviewer.",
  offer_changed:
    "The current reward doesn’t match the invitation. Check the original offer before issuing a reward.",
  media_required: "This program only rewards reviews with a photo or video.",
  erased: "The reviewer's data was erased, so no coupon can be issued.",
  loyalty_connector_missing:
    "Loyalty points are set as the reward, but no loyalty connector is on. Add one under Settings, then Integrations.",
  free_product_review:
    "This review was written for a free product. It keeps that disclosure, so no coupon is issued.",
  tenant_inactive: "The shop was uninstalled while the coupon was made, so it was withdrawn.",
  checks_not_passed:
    "This review did not pass the automatic checks. The coupon can be issued once it is published.",
  order_already_rewarded:
    "Another review already has this order’s reward or reservation. This review keeps its incentive disclosure.",
} as const;

type DecisionKind = "unpublish" | "change_reason" | "revert";

const ELIGIBLE_STATES: Readonly<Record<DecisionKind, readonly DecidedItem["state"][]>> = {
  unpublish: ["published"],
  change_reason: ["rejected", "unpublished"],
  revert: ["rejected", "unpublished"],
};

/** The review as the operator saw it when they opened a decision. A later refresh never changes it. */
interface DecisionTarget {
  readonly state: DecidedItem["state"];
  readonly revisionN: number;
  readonly decisionId: string;
  readonly title: string | null;
  readonly body: string;
  readonly flags: DecidedItem["flags"];
}

interface DecisionSession {
  readonly kind: DecisionKind;
  readonly session: number;
  readonly target: DecisionTarget;
}

/** Why the drawer's review can't be decided on yet: its latest status is being checked, or that check failed. */
export type DrawerHold =
  { readonly kind: "checking" } | { readonly kind: "unreachable"; readonly onRetry: () => void };

const targetOf = (item: DecidedItem): DecisionTarget => ({
  state: item.state,
  revisionN: item.revisionN,
  decisionId: item.decision.id,
  title: item.title,
  body: item.body,
  flags: item.flags,
});

const sameTarget = (a: DecisionTarget, b: DecisionTarget): boolean =>
  a.state === b.state &&
  a.revisionN === b.revisionN &&
  a.decisionId === b.decisionId &&
  a.title === b.title &&
  a.body === b.body &&
  a.flags.length === b.flags.length &&
  a.flags.every((flag, i) => {
    const other = b.flags[i];
    return (
      other !== undefined &&
      flag.id === other.id &&
      flag.check === other.check &&
      flag.status === other.status &&
      flag.span === other.span
    );
  });

export function ReviewDrawer(props: {
  readonly item: DecidedItem | null;
  readonly hold?: DrawerHold | null;
  readonly listUnavailable?: boolean;
  readonly metadataHold?: MetadataHold | null;
  readonly listFetchGen?: MetadataFetchGen | undefined;
  readonly onMetaWriteStart?: ((reviewId: string) => void) | undefined;
  readonly onMetaWriteEnd?: ((reviewId: string, outcome: MetaWriteOutcome) => void) | undefined;
  /** Focus the reply box when the drawer opens, for the feed's Reply button. */
  readonly startInReply?: boolean;
  readonly reloadList: () => void;
  readonly onClose: () => void;
}) {
  const {
    item,
    hold = null,
    metadataHold = null,
    listFetchGen,
    onMetaWriteStart,
    onMetaWriteEnd,
    startInReply = false,
    onClose,
  } = props;
  return (
    <Dialog open={item !== null} onOpenChange={(open) => !open && onClose()}>
      <DialogContent
        data-review-drawer=""
        className="top-0 right-0 left-auto h-dvh max-h-none w-full max-w-none translate-x-0 translate-y-0 overflow-y-auto overflow-x-hidden rounded-none p-4 sm:max-w-xl sm:p-6"
      >
        {item ? (
          <DrawerBody
            key={item.id}
            item={item}
            hold={hold}
            listUnavailable={props.listUnavailable === true}
            metadataHold={metadataHold}
            listFetchGen={listFetchGen}
            onMetaWriteStart={onMetaWriteStart}
            onMetaWriteEnd={onMetaWriteEnd}
            reloadList={props.reloadList}
            startInReply={startInReply}
            onClose={onClose}
          />
        ) : (
          <DialogHeader>
            <DialogTitle>Review</DialogTitle>
          </DialogHeader>
        )}
      </DialogContent>
    </Dialog>
  );
}

export function DrawerBody(props: {
  readonly item: DecidedItem;
  readonly reloadList: () => void;
  readonly hold?: DrawerHold | null;
  readonly listUnavailable?: boolean;
  readonly metadataHold?: MetadataHold | null;
  readonly listFetchGen?: MetadataFetchGen | undefined;
  readonly onMetaWriteStart?: ((reviewId: string) => void) | undefined;
  readonly onMetaWriteEnd?: ((reviewId: string, outcome: MetaWriteOutcome) => void) | undefined;
  readonly startInReply?: boolean;
  readonly onClose: () => void;
}) {
  const {
    item,
    hold: drawerHold = null,
    metadataHold = null,
    listFetchGen,
    onMetaWriteStart,
    onMetaWriteEnd,
    startInReply = false,
    onClose,
  } = props;
  const { client } = useStudio();
  const tenant = useTenant();
  const { shadowMode } = useShellDisplay();
  const formatTime = useStoreTime();
  const [decision, setDecision] = useState<DecisionSession | null>(null);
  const sessionRef = useRef(0);
  const openDecision = (kind: DecisionKind) =>
    setDecision({ kind, session: ++sessionRef.current, target: targetOf(item) });
  const closeDecision = () => {
    sessionRef.current += 1;
    setDecision(null);
  };
  const [pendingSessions, setPendingSessions] = useState<ReadonlySet<number>>(new Set());
  const [coupon, setCoupon] = useState<AdminIncentiveIssueResult | null>(null);

  const decide = useAction(
    async (payload: unknown, session: number) => {
      setPendingSessions((all) => new Set(all).add(session));
      try {
        const result = await client.decideReview(item.id, {
          decision: payload,
          commandId: crypto.randomUUID(),
        });
        if (sessionRef.current === session) onClose();
        return result;
      } finally {
        setPendingSessions((all) => {
          const next = new Set(all);
          next.delete(session);
          return next;
        });
      }
    },
    { success: "Decision saved" },
  );
  const hold: DecisionHold | null =
    drawerHold?.kind === "checking"
      ? { message: "Checking latest review status…", action: null }
      : drawerHold
        ? {
            message: "We couldn't check this review's latest status.",
            action: { label: "Retry", onClick: drawerHold.onRetry },
          }
        : decision === null || sameTarget(decision.target, targetOf(item))
          ? null
          : ELIGIBLE_STATES[decision.kind].includes(item.state)
            ? {
                message: "This review changed while you were editing. Refresh target to continue.",
                action: {
                  label: "Refresh target",
                  onClick: () =>
                    setDecision((current) => current && { ...current, target: targetOf(item) }),
                },
              }
            : {
                message: "This action no longer applies to this review's current state.",
                action: { label: "Close", onClick: closeDecision },
              };
  const pending = decision !== null && pendingSessions.has(decision.session);
  const submit = (evidence?: EvidenceSubmission) => {
    if (!decision || hold) return;
    const { kind, target, session } = decision;
    void decide.run(
      kind === "revert"
        ? { action: "revert", decisionId: target.decisionId }
        : kind === "unpublish"
          ? { action: "unpublish", revision: target.revisionN, ...evidence }
          : { action: "change_reason", decisionId: target.decisionId, ...evidence },
      session,
    );
  };
  const nested = decision?.kind === "revert" ? null : (decision?.kind ?? null);
  const issue = useAction(() => client.issueIncentive(item.id), {
    onSuccess: (result) => setCoupon(result),
  });

  return (
    <div className="min-w-0 space-y-4">
      <DialogHeader>
        <DialogTitle className="[overflow-wrap:anywhere]">
          {visibleTitle(item.title, item.rating) ?? "Review"}
        </DialogTitle>
        <DialogDescription>
          {item.authorDisplayName ?? "Anonymous"} · {productLabel(item.productId, item.productName)}{" "}
          · {formatTime(item.submittedAt)}
        </DialogDescription>
      </DialogHeader>

      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <RatingStars rating={item.rating} />
        <Badge tone={REVIEW_STATE_TONES[item.state]}>{REVIEW_STATE_LABELS[item.state]}</Badge>
        {item.verifiedBuyer ? <Badge tone="ok">Verified buyer</Badge> : null}
        {item.affiliation !== "none" ? (
          <Badge tone="warn">{item.affiliation === "employee" ? "Employee" : "Affiliated"}</Badge>
        ) : null}
        {item.incentiveDisclosed ? <Badge tone="neutral">Incentive disclosed</Badge> : null}
      </div>
      <p className="text-sm whitespace-pre-wrap text-ds-foreground [overflow-wrap:anywhere]">
        {item.body}
      </p>

      <SectionCard title="Decision">
        <div className="flex flex-wrap gap-2">
          {ELIGIBLE_STATES.unpublish.includes(item.state) ? (
            <Button
              size="sm"
              variant="secondary"
              disabled={drawerHold !== null}
              onClick={() => openDecision("unpublish")}
            >
              Hide
            </Button>
          ) : null}
          {ELIGIBLE_STATES.change_reason.includes(item.state) ? (
            <Button
              size="sm"
              variant="secondary"
              disabled={drawerHold !== null}
              onClick={() => openDecision("change_reason")}
            >
              Change reason
            </Button>
          ) : null}
          {ELIGIBLE_STATES.revert.includes(item.state) ? (
            <Button
              size="sm"
              variant="ghost"
              disabled={drawerHold !== null}
              onClick={() => openDecision("revert")}
            >
              Revert
            </Button>
          ) : null}
        </div>
        {hold && nested === null ? <HoldNotice hold={hold} /> : null}
        {decision?.kind === "revert" ? (
          <div
            role="alert"
            className="min-w-0 space-y-2 rounded-ds-sm border border-ds-line bg-ds-subtle p-3 text-sm"
          >
            <p>
              Revert the latest decision on this review? It goes back to the state before that
              decision.
            </p>
            <div className="flex flex-wrap gap-2">
              <Button
                size="sm"
                variant="danger"
                disabled={decide.blocked || pending || hold !== null}
                onClick={() => submit()}
              >
                {pending ? "Reverting…" : "Yes, revert"}
              </Button>
              <Button size="sm" variant="ghost" onClick={closeDecision}>
                Keep it
              </Button>
            </div>
          </div>
        ) : null}
      </SectionCard>

      {item.state === "published" &&
        canMutate(tenant) &&
        !shadowMode &&
        drawerHold === null &&
        !props.listUnavailable &&
        typeof client.getReviewFeature === "function" &&
        typeof client.setReviewFeature === "function" && (
          <ReviewFeature
            key={JSON.stringify([
              tenant.state,
              tenant.state === "verified" ? tenant.tenantId : tenant.store.domain,
              item.id,
              item.revisionN,
              item.decision.id,
            ])}
            item={item}
            reloadList={props.reloadList}
          />
        )}
      {item.productId && typeof client.getFitEvidence === "function" && (
        <FitPanel
          key={JSON.stringify([
            tenant.state,
            tenant.state === "verified" ? tenant.tenantId : null,
            item.productId,
          ])}
          client={client}
          productId={item.productId}
          openReviewId={item.id}
          disabled={drawerHold !== null || props.listUnavailable === true}
          onClaim={
            canMutate(tenant) &&
            typeof client.getReviewFollowUp === "function" &&
            typeof client.saveReviewFollowUp === "function"
              ? props.reloadList
              : undefined
          }
        />
      )}
      {typeof client.getReviewFollowUp === "function" && (
        <FollowUpPanel
          key={"follow-up:" + item.id}
          reviewId={item.id}
          reloadList={props.reloadList}
          disabled={drawerHold !== null}
        />
      )}
      <AuditTimeline reviewId={item.id} />
      <ReplyComposer
        key={"reply:" + item.id}
        item={item}
        sourceUnavailable={drawerHold !== null || props.listUnavailable === true}
        autoFocus={startInReply}
      />
      {/* The translate endpoint answers 404 for a review that is not published. */}
      {item.state === "published" ? (
        <TranslateReview key={"translation:" + item.id} item={item} />
      ) : null}
      <AffiliationForm
        item={item}
        hold={
          metadataHold ??
          (drawerHold === null
            ? null
            : drawerHold.kind === "checking"
              ? "refreshing"
              : "unavailable")
        }
        listFetchGen={listFetchGen}
        onWriteStart={onMetaWriteStart}
        onWriteEnd={onMetaWriteEnd}
      />
      <AttributesEditor
        item={item}
        hold={
          metadataHold ??
          (drawerHold === null
            ? null
            : drawerHold.kind === "checking"
              ? "refreshing"
              : "unavailable")
        }
        listFetchGen={listFetchGen}
        onWriteStart={onMetaWriteStart}
        onWriteEnd={onMetaWriteEnd}
      />

      <SectionCard
        title="Incentive coupon"
        description="Thank the reviewer with the coupon from your incentive program."
      >
        <Button
          size="sm"
          variant="secondary"
          disabled={issue.disabled}
          onClick={() => void issue.run()}
        >
          {issue.pending ? "Issuing…" : "Issue incentive coupon"}
        </Button>
        {coupon ? (
          <p data-coupon-result="" role="status" className="text-sm">
            {coupon.issued ? (
              <>
                {coupon.issuance.couponCode ? (
                  <Mono>{coupon.issuance.couponCode}</Mono>
                ) : (
                  "Reward issued"
                )}
                {coupon.alreadyIssued ? " (issued earlier)" : ""}
              </>
            ) : (
              COUPON_REFUSALS[coupon.reason]
            )}
          </p>
        ) : null}
      </SectionCard>

      <EvidenceDialog
        open={nested !== null}
        onOpenChange={(open) => !open && closeDecision()}
        title={nested === "unpublish" ? "Hide this review" : "Change the reason"}
        description={
          nested === "unpublish"
            ? "Take it off your site. Pick the reason and show the evidence."
            : "Correct the reason for this decision. Pick the reason and show the evidence."
        }
        submitLabel={nested === "unpublish" ? "Hide review" : "Change reason"}
        reviewTitle={decision?.target.title ?? null}
        reviewBody={decision?.target.body ?? ""}
        flags={decision?.target.flags ?? []}
        pending={pending}
        disabled={decide.blocked}
        hold={hold}
        onSubmit={submit}
      />
    </div>
  );
}
