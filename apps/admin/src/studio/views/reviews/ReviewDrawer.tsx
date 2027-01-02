import { FollowUpPanel } from "./FollowUpPanel.tsx";
import { FitPanel } from "./FitPanel.tsx";
import { useTenant, canMutate } from "../../runtime.tsx";
import { TriangleAlert } from "lucide-react";
import { rewardLabel } from "../reward.ts";
import { type AdminIncentiveIssueResult, ReviewsAdminApiError } from "../../../client.ts";
import { createPortal } from "react-dom";
import {
  Badge,
  Button,
  SidePanel,
  Disclosure,
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogDescription,
} from "@archwayai/ui";
import { useRef, useState } from "react";
import {
  describeError,
  type MetaWriteOutcome,
  useAction,
  useResource,
  useStudio,
} from "../../runtime.tsx";
import { ResourceView, RatingStars, useStoreTime } from "../../ui.tsx";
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
  program_disabled: "Incentive coupons are turned off. Turn them on under Requests first.",
  order_inactive: "Check that the order is active and still belongs to this reviewer.",
  offer_changed:
    "The current reward doesn’t match the invitation. Check the original offer before issuing a reward.",
  media_required: "This program only rewards reviews with a photo or video.",
  erased: "The reviewer's data was erased, so no coupon can be issued.",
  loyalty_connector_missing:
    "Loyalty points are set as the reward, but no loyalty connector is on. Add one under Settings, then Services.",
  free_product_review:
    "This review was written for a free product. It keeps that disclosure, so no coupon is issued.",
  checks_not_passed:
    "This review did not pass the automatic checks. The coupon can be issued once it is published.",
  order_already_rewarded:
    "Another review already has this order’s reward or reservation. This review keeps its incentive disclosure.",
  tenant_inactive: "The shop was uninstalled while the coupon was made, so it was withdrawn.",
} as const;

type DecisionKind = "unpublish" | "change_reason" | "revert" | "release_hold";

const ELIGIBLE_STATES: Readonly<Record<DecisionKind, readonly DecidedItem["state"][]>> = {
  unpublish: ["published"],
  change_reason: ["rejected", "unpublished"],
  revert: ["rejected", "unpublished"],
  release_hold: ["unpublished"],
};

/**
 * An import kept this review offline for its source status. Its decision is the import's publish,
 * so Revert would undo that. Publishing releases the hold instead, as its own audited decision.
 */
const heldAtSource = (item: DecidedItem): boolean =>
  item.heldBackAs != null && ELIGIBLE_STATES.release_hold.includes(item.state);

/** Decisions confirmed in a plain dialog, with no reason or evidence. */
type ConfirmKind = Extract<DecisionKind, "revert" | "release_hold">;

const CONFIRM_COPY: Readonly<
  Record<
    ConfirmKind,
    {
      readonly title: string;
      readonly description: string;
      readonly confirm: string;
      readonly pending: string;
    }
  >
> = {
  revert: {
    title: "Revert this decision?",
    description: "This records another decision. The review may return to Waiting.",
    confirm: "Yes, revert",
    pending: "Reverting…",
  },
  release_hold: {
    title: "Release the source hold?",
    description:
      "The import kept this review offline because of its status in the source app. Releasing publishes it on your storefront and records who released it. The import's decision stays in the history.",
    confirm: "Release and publish",
    pending: "Releasing…",
  },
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
  readonly metadataHold?: MetadataHold | null;
  readonly listFetchGen?: MetadataFetchGen | undefined;
  readonly onMetaWriteStart?: ((reviewId: string) => void) | undefined;
  readonly onMetaWriteEnd?: ((reviewId: string, outcome: MetaWriteOutcome) => void) | undefined;
  /** Focus the reply box when the drawer opens, for the feed's Reply button. */
  readonly startInReply?: boolean;
  readonly reloadList: () => void;
  readonly listHold?: "checking" | "unavailable" | undefined;
  readonly onReloadItem?: (() => void) | undefined;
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
  const [footer, setFooter] = useState<HTMLDivElement | null>(null);
  if (!item) return null;
  return (
    <SidePanel
      footer={<div ref={setFooter} className="flex flex-wrap items-center gap-2" />}
      recordKey={item.id}
      title="One review"
      onClose={onClose}
    >
      <div data-review-drawer="">
        <DrawerBody
          reloadList={props.reloadList}
          listHold={props.listHold}
          onReloadItem={props.onReloadItem}
          footer={footer}
          key={item.id}
          item={item}
          hold={hold}
          metadataHold={metadataHold}
          listFetchGen={listFetchGen}
          onMetaWriteStart={onMetaWriteStart}
          onMetaWriteEnd={onMetaWriteEnd}
          startInReply={startInReply}
          onClose={onClose}
        />
      </div>
    </SidePanel>
  );
}

export function DrawerBody(props: {
  readonly footer?: HTMLDivElement | null;
  readonly item: DecidedItem;
  readonly hold?: DrawerHold | null;
  readonly metadataHold?: MetadataHold | null;
  readonly listFetchGen?: MetadataFetchGen | undefined;
  readonly onMetaWriteStart?: ((reviewId: string) => void) | undefined;
  readonly onMetaWriteEnd?: ((reviewId: string, outcome: MetaWriteOutcome) => void) | undefined;
  readonly startInReply?: boolean;
  readonly reloadList: () => void;
  readonly listHold?: "checking" | "unavailable" | undefined;
  readonly onReloadItem?: (() => void) | undefined;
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
  const formatTime = useStoreTime(true);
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
  const rewardHeading = useRef<HTMLHeadingElement>(null);
  const originalReview = useRef<HTMLParagraphElement>(null);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [replyReady, setReplyReady] = useState(false);

  const inlineRefusal = useRef<unknown>(null);
  const [hideRefused, setHideRefused] = useState(false);
  const [refusal, setRefusal] = useState<{ session: number; error: ReviewsAdminApiError } | null>(
    null,
  );
  const decide = useAction(
    async (payload: unknown, session: number, kind: DecisionKind) => {
      setPendingSessions((all) => new Set(all).add(session));
      try {
        const result = await client.decideReview(item.id, {
          decision: payload,
          commandId: crypto.randomUUID(),
        });
        if (sessionRef.current === session) onClose();
        return result;
      } catch (error) {
        if (
          sessionRef.current === session &&
          error instanceof ReviewsAdminApiError &&
          (error.status === 403 || error.code === "stale_revision")
        ) {
          if (error.status === 403 && kind === "unpublish") {
            inlineRefusal.current = error;
            setHideRefused(true);
            closeDecision();
          } else {
            inlineRefusal.current = error;
            setRefusal({ session, error });
          }
        }
        throw error;
      } finally {
        setPendingSessions((all) => {
          const next = new Set(all);
          next.delete(session);
          return next;
        });
      }
    },
    {
      success: "Decision saved",
      errorShownInline: (error) => error != null && inlineRefusal.current === error,
    },
  );
  const denied = decision && refusal?.session === decision.session ? refusal.error : null;
  const hold: DecisionHold | null =
    denied && decision
      ? denied.status === 403
        ? {
            message:
              decision.kind === "unpublish"
                ? "You do not have permission to hide this review. A store admin can check your Reviews access."
                : "You don't have permission for this. Ask a store lead to make this change.",
            action: null,
          }
        : {
            message: "This review changed",
            detail: "Open the latest review before you decide again.",
            action: {
              label: "Try again",
              onClick: () => {
                props.onReloadItem?.();
                openDecision(decision.kind);
              },
            },
          }
      : drawerHold?.kind === "checking"
        ? { message: "Checking latest review status…", action: null }
        : drawerHold
          ? {
              message: "We couldn't check this review's latest status.",
              action: { label: "Try again", onClick: drawerHold.onRetry },
            }
          : decision === null || sameTarget(decision.target, targetOf(item))
            ? null
            : ELIGIBLE_STATES[decision.kind].includes(item.state)
              ? {
                  message:
                    "This review changed while you were editing. Refresh target to continue.",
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
        : kind === "release_hold"
          ? { action: "publish", revision: target.revisionN }
          : kind === "unpublish"
            ? { action: "unpublish", revision: target.revisionN, ...evidence }
            : { action: "change_reason", decisionId: target.decisionId, ...evidence },
      session,
      kind,
    );
  };
  const nested =
    decision?.kind === "unpublish" || decision?.kind === "change_reason" ? decision.kind : null;
  const confirming =
    decision?.kind === "revert" || decision?.kind === "release_hold" ? decision.kind : null;
  const confirmCopy = CONFIRM_COPY[confirming ?? "revert"];
  const sourceHold = heldAtSource(item);
  const program = useResource("getIncentiveProgram", () => client.getIncentiveProgram());
  const issue = useAction(() => client.issueIncentive(item.id), {
    errorShownInline: () => true,
    onSuccess: setCoupon,
  });
  const issuance = coupon?.issued ? coupon.issuance : null;
  const confirmed = issuance?.state === "issued" && !issuance.revocationPending;
  const rewardHold = drawerHold
    ? drawerHold.kind === "checking"
      ? { message: "Checking this review’s latest status…" }
      : {
          message: "Rewards are paused because this review’s latest status could not be checked.",
          retry: { label: "Recheck review", run: drawerHold.onRetry },
        }
    : props.listHold === "checking"
      ? { message: "Checking the latest review list…" }
      : props.listHold === "unavailable"
        ? {
            message: "Rewards are paused because the review list could not be refreshed.",
            retry: { label: "Refresh review list", run: props.reloadList },
          }
        : null;
  const rewardRetry = rewardHold?.retry;
  const sourceUnavailable = drawerHold !== null || props.listHold !== undefined;

  const hide = ELIGIBLE_STATES.unpublish.includes(item.state) ? (
    <Button
      size="sm"
      variant={nested === "unpublish" || drawerHold ? "secondary" : "ghost"}
      disabled={hideRefused || drawerHold !== null}
      onClick={() => openDecision("unpublish")}
    >
      Hide
    </Button>
  ) : null;
  return (
    <div className="min-w-0 space-y-4">
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <RatingStars rating={item.rating} />
        <Badge tone={REVIEW_STATE_TONES[item.state]}>{REVIEW_STATE_LABELS[item.state]}</Badge>
        <span className="ml-auto text-[13px] text-ds-muted">{formatTime(item.submittedAt)}</span>
        {item.verifiedBuyer ? <Badge tone="ok">Verified buyer</Badge> : null}
        {item.affiliation !== "none" ? (
          <Badge tone="warn">{item.affiliation === "employee" ? "Employee" : "Affiliated"}</Badge>
        ) : null}
        {item.incentiveDisclosed ? <Badge tone="neutral">Incentive disclosed</Badge> : null}
      </div>
      {visibleTitle(item.title, item.rating) ? (
        <h3 className="text-lg leading-6 font-semibold">{visibleTitle(item.title, item.rating)}</h3>
      ) : null}
      <p className="text-[13px] leading-[18px] text-ds-dim">
        {item.authorDisplayName ?? "Anonymous"}, {productLabel(item.productId, item.productName)}
      </p>
      <p
        data-original-review=""
        ref={originalReview}
        tabIndex={-1}
        className="text-sm whitespace-pre-wrap text-ds-foreground [overflow-wrap:anywhere]"
      >
        {item.body}
      </p>
      {hideRefused ? (
        <div
          role="alert"
          className="rounded-ds-md border border-ds-line bg-ds-subtle p-3 text-[13px] leading-[18px] text-ds-muted"
        >
          <TriangleAlert className="inline size-4 text-ds-danger" />{" "}
          <strong className="text-sm font-medium text-ds-foreground">
            You do not have permission to hide this review.
          </strong>{" "}
          A store admin can check your Reviews access.
        </div>
      ) : null}
      <div className="space-y-3 rounded-ds-md border border-ds-line p-4 text-[13px] leading-[18px]">
        <h3
          ref={rewardHeading}
          tabIndex={-1}
          className="-mx-4 border-b border-ds-line px-4 pb-3 text-sm font-medium"
        >
          Thank-you reward
        </h3>
        <ResourceView resource={program} label="reward settings">
          {(p) => (
            <dl className="grid grid-cols-[auto_1fr] gap-2 [&_dd]:text-right [&_dt]:text-ds-muted">
              <dt>Reward</dt>
              <dd>{p.enabled ? rewardLabel(p) : "Turned off"}</dd>
              <dt>Eligibility</dt>
              <dd>
                Same for every rating.{" "}
                {item.state !== "published" ? "Requires a published review. " : null}
                {p.requireMedia ? "Requires a photo or video" : "No photo or video required"}.
              </dd>
            </dl>
          )}
        </ResourceView>
        {coupon ? (
          <p data-coupon-result="" role="status" className="text-ds-muted [overflow-wrap:anywhere]">
            {issuance ? (
              <>
                <Badge tone={confirmed ? "ok" : "warn"}>
                  {issuance.state === "pending"
                    ? "Issuance pending"
                    : issuance.state === "revoked"
                      ? "Revoked"
                      : issuance.state === "erased"
                        ? "Erased"
                        : issuance.revocationPending
                          ? "Revocation pending"
                          : coupon.issued && coupon.alreadyIssued
                            ? "Issued earlier"
                            : "Issued"}
                </Badge>{" "}
                {confirmed && issuance.issuedAt ? formatTime(issuance.issuedAt) : null}{" "}
                {rewardLabel(issuance)} {issuance.couponCode}
                {confirmed && (
                  <span className="mt-2 block">
                    {issuance.couponCode
                      ? "This review already earned a code."
                      : "This review already earned a reward."}
                  </span>
                )}
              </>
            ) : !coupon.issued ? (
              COUPON_REFUSALS[coupon.reason]
            ) : null}
          </p>
        ) : null}
        {issue.error ? (
          <p role="alert" className="rounded-ds-md border border-ds-line bg-ds-subtle p-3 text-sm">
            <TriangleAlert className="inline size-4 text-ds-danger" />{" "}
            <strong>Delivery could not be confirmed.</strong> Check the result before trying again.
            The same coupon is reused.{" "}
            {issue.error instanceof ReviewsAdminApiError && issue.error.status < 500
              ? describeError(issue.error).description
              : null}
          </p>
        ) : null}
        {rewardHold ? (
          <div className="space-y-2">
            <p role="status" className="text-ds-muted">
              {rewardHold.message}
            </p>
            {rewardRetry && (
              <Button
                size="sm"
                variant="secondary"
                className="w-full"
                onClick={() => {
                  rewardHeading.current?.focus({ preventScroll: true });
                  rewardRetry.run();
                }}
              >
                {rewardRetry.label}
              </Button>
            )}
          </div>
        ) : !confirmed ? (
          <p className="text-ds-muted">Eligibility is checked when you issue the reward.</p>
        ) : null}
        <Button
          size="sm"
          className="w-full"
          variant={
            confirmed || sourceUnavailable || issue.error || historyOpen || replyReady
              ? "secondary"
              : "primary"
          }
          disabled={issue.disabled || confirmed || sourceUnavailable}
          onClick={() => void issue.run()}
        >
          {issue.pending ? "Issuing…" : "Issue reward"}
        </Button>
      </div>
      <ReplyComposer
        footer={props.footer}
        onReadyChange={setReplyReady}
        onPosted={onClose}
        sourceUnavailable={sourceUnavailable}
        item={item}
        autoFocus={startInReply}
        history={
          <Disclosure
            className="summary-card"
            summary={
              <span className={historyOpen ? "text-[15px] font-semibold" : "text-sm font-medium"}>
                History and details
              </span>
            }
            onToggle={(event) => setHistoryOpen(event.currentTarget.open)}
          >
            <div className="space-y-4">
              <AuditTimeline key={item.id} item={item}>
                {ELIGIBLE_STATES.change_reason.includes(item.state) ? (
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={drawerHold !== null}
                    onClick={() => openDecision("change_reason")}
                  >
                    Change reason
                  </Button>
                ) : null}
                {sourceHold ? (
                  <Button
                    size="sm"
                    variant="secondary"
                    disabled={drawerHold !== null}
                    onClick={() => openDecision("release_hold")}
                  >
                    Release source hold
                  </Button>
                ) : ELIGIBLE_STATES.revert.includes(item.state) ? (
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={drawerHold !== null}
                    onClick={() => openDecision("revert")}
                  >
                    Revert
                  </Button>
                ) : null}
              </AuditTimeline>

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
                secondary={replyReady}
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
            </div>
          </Disclosure>
        }
      />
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
          disabled={sourceUnavailable}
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
      {item.state === "published" ? (
        <TranslateReview
          key={item.id}
          item={item}
          onShowOriginal={() => originalReview.current?.focus()}
        />
      ) : null}
      {hideRefused && props.footer
        ? createPortal(
            <Button size="sm" variant="secondary" onClick={onClose}>
              Close
            </Button>,
            props.footer,
          )
        : null}
      {props.footer ? createPortal(hide, props.footer) : hide}
      {hold && decision === null ? <HoldNotice hold={hold} /> : null}{" "}
      <Dialog
        open={confirming !== null}
        onOpenChange={(open) => {
          if (!open) closeDecision();
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{confirmCopy.title}</DialogTitle>
            <DialogDescription>{confirmCopy.description}</DialogDescription>
          </DialogHeader>
          {hold ? <HoldNotice hold={hold} /> : null}
          <DialogFooter>
            {" "}
            <Button size="sm" variant="ghost" onClick={closeDecision}>
              Cancel
            </Button>
            <Button
              size="sm"
              variant="primary"
              disabled={decide.blocked || pending || hold !== null}
              onClick={() => submit()}
            >
              {pending ? confirmCopy.pending : confirmCopy.confirm}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <EvidenceDialog
        key={decision?.session}
        open={nested !== null}
        onOpenChange={(open) => !open && closeDecision()}
        title={nested === "unpublish" ? "Hide this review?" : "Change the reason?"}
        description={
          nested === "unpublish"
            ? denied?.status === 409
              ? "The review stops showing in your store. Give a reason and evidence."
              : "The review stops showing in your store. Record a reason and evidence."
            : "Choose a reason and show what supports it. Ratings are hidden in Waiting."
        }
        submitLabel={
          nested === "unpublish" ? (denied?.status === 409 ? "Hide review" : "Hide") : "Save reason"
        }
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
