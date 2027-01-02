import { ReviewSection } from "./ReviewSection.tsx";
import { createPortal } from "react-dom";
import { productLabel } from "./product.ts";
import { TriangleAlert } from "lucide-react";
import { DraftGuard } from "../../DraftGuard.tsx";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogFooter,
  DialogTitle,
  DialogDescription,
} from "@archwayai/ui";
import { Badge, Button, Checkbox, SelectField } from "@archwayai/ui";
import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from "react";
import {
  isChoiceList,
  REVIEW_ATTRIBUTE_LIMITS,
  validateReviewAttributes,
} from "../../../../../../src/domain/review-attributes.ts";
import { ReviewError } from "../../../../../../src/domain/errors.ts";
import { TeamReplies } from "./ReplyTemplates.tsx";
import { lintMerchantReply } from "../../../../../../src/domain/reply-lint.ts";
import type { ReplySource } from "../../../../../../src/domain/reply-source.ts";
import {
  type AdminAffiliation,
  type AdminAuditEntry,
  type AdminDecidedReviewPage,
  type AdminReviewAttribute,
  type AdminTranslateReviewResult,
  ReviewsAdminApiError,
} from "../../../client.ts";
import {
  DEFAULT_LOCALE,
  languageDisplayName,
  type Locale,
} from "../../../../../../src/domain/locales.ts";
import { LOCALE_OPTIONS } from "../../locale-options.ts";
import { type MetaWriteOutcome, useAction, useResource, useStudio } from "../../runtime.tsx";
import {
  CodeBlock,
  Field,
  inputClass,
  ResourceView,
  TechnicalDetails,
  useStoreTime,
} from "../../ui.tsx";
import { contentErrorCopy, LINT_COPY } from "./content-errors.ts";
import { REASON_LABELS } from "./evidence.ts";
import { OffsetRecovery } from "./OffsetRecovery.tsx";

export type DecidedItem = AdminDecidedReviewPage["items"][number];

export const reviewTimelineKey = (reviewId: string): string =>
  `getReviewTimeline:${JSON.stringify(reviewId)}`;

export const REPLIES_PAGE_SIZE = 20;

export const reviewRepliesKey = (reviewId: string, offset: number): string =>
  `listReviewReplies:${JSON.stringify({ reviewId, limit: REPLIES_PAGE_SIZE, offset })}`;

function describeEntry(entry: AdminAuditEntry): string {
  if (entry.kind === "revision")
    return entry.n === 1 ? "Review received" : `Revision ${entry.n} was submitted.`;
  if (entry.kind === "erased") return "The reviewer's personal data was erased.";
  const { action, reason, actor } = entry.decision;
  const who =
    actor.kind === "person"
      ? "a team member"
      : actor.kind === "rule"
        ? "an automatic rule"
        : "an import";
  const why = reason ? ` for “${REASON_LABELS[reason]}”` : "";
  switch (action) {
    case "publish":
      return `Published by ${who}.`;
    case "reject":
      return `Rejected by ${who}${why}.`;
    case "unpublish":
      return `Hidden by ${who}${why}.`;
    case "revert":
      return `A decision was reverted by ${who}.`;
  }
}

export function AuditTimeline(props: {
  readonly item: DecidedItem;
  readonly children?: ReactNode;
}) {
  const [limit, setLimit] = useState(2);
  const { item } = props;
  const source =
    item.source === "request_email"
      ? "Review request email"
      : item.source?.replaceAll("_", " ") || "Not known";
  const { client } = useStudio();
  const formatTime = useStoreTime();
  const timeline = useResource(reviewTimelineKey(item.id), () => client.getReviewTimeline(item.id));
  return (
    <div className="space-y-3">
      <ResourceView resource={timeline} label="history">
        {({ entries }) => (
          <ol className="min-w-0 space-y-3">
            {entries
              .toSorted((a, b) => new Date(b.at).getTime() - new Date(a.at).getTime())
              .slice(0, limit)
              .map((entry, index) => (
                <li key={`${entry.kind}-${index}`} className="min-w-0 space-y-1 text-sm">
                  <p className="float-right text-xs text-ds-muted tabular-nums">
                    {formatTime(entry.at)}
                  </p>
                  <p className="text-ds-foreground">{describeEntry(entry)}</p>
                  {entry.kind === "revision" && entry.n === 1 ? (
                    <p className="text-[13px] leading-[18px] text-ds-muted">
                      {item.verifiedBuyer ? "Buyer · " : ""}
                      {source}
                    </p>
                  ) : null}
                  {entry.kind === "decision" ? (
                    <p className="text-xs text-ds-muted">
                      Moderation{entry.decision.actor.role ? " · " + entry.decision.actor.role : ""}
                    </p>
                  ) : null}
                  {entry.kind === "decision" ? (
                    <TechnicalDetails>
                      <CodeBlock label="Decision details">
                        {JSON.stringify(
                          {
                            decisionId: entry.decision.id,
                            commandId: entry.decision.commandId,
                            revision: entry.decision.revisionN,
                            stateBefore: entry.decision.stateBefore,
                            stateAfter: entry.decision.stateAfter,
                            revertsDecisionId: entry.decision.revertsDecisionId,
                            evidence: entry.decision.evidence,
                          },
                          null,
                          2,
                        )}
                      </CodeBlock>
                    </TechnicalDetails>
                  ) : null}
                </li>
              ))}
          </ol>
        )}
      </ResourceView>
      <dl className="grid grid-cols-[auto_1fr] gap-2 text-[13px] leading-[18px] [&_dt]:text-ds-muted [&_dd]:text-right">
        <dt>Source</dt>
        <dd>{source}</dd>
        <dt>Buyer evidence</dt>
        <dd>{item.verifiedBuyer ? "Verified purchase" : "Not verified"}</dd>
        <dt>Product</dt>
        <dd>{productLabel(item.productId, item.productName)}</dd>
      </dl>
      <div className="flex flex-wrap gap-2">
        {timeline.status === "ready" && timeline.data.entries.length > limit ? (
          <Button variant="secondary" size="sm" onClick={() => setLimit((n) => n + 10)}>
            Load older entries
          </Button>
        ) : null}
        {props.children}
      </div>
    </div>
  );
}

const emailCaption = {
  unconfirmed: "Email status unconfirmed",
  queued: "Queued for email",
  accepted: "Accepted by email service",
} as const;

export function ReplyHistory(props: {
  readonly reviewId: string;
  readonly deliveryCheck?: number | undefined;
  readonly replyCount: number;
  readonly reviewPublished: boolean;
  readonly notices: ReadonlyMap<string, string>;
  readonly onShown: (replyId: string) => void;
}) {
  const { client, revision } = useStudio();
  const formatTime = useStoreTime();
  const [paging, setPaging] = useState<{
    readonly offset: number;
    readonly history: readonly number[];
  }>({ offset: 0, history: [] });
  const { offset } = paging;
  const replies = useResource(reviewRepliesKey(props.reviewId, offset), () =>
    client.listReviewReplies(props.reviewId, { limit: REPLIES_PAGE_SIZE, offset }),
  );
  // History runs oldest first. Preserve the current page and any open reply editor.
  const lastCheck = useRef({ check: props.deliveryCheck, revision });
  const { reload } = replies;
  useEffect(() => {
    // A list invalidation already fetches history for the new revision.
    if (
      props.deliveryCheck !== undefined &&
      props.deliveryCheck !== lastCheck.current.check &&
      revision === lastCheck.current.revision
    )
      reload();
    lastCheck.current = { check: props.deliveryCheck, revision };
  }, [props.deliveryCheck, revision, reload]);
  const checkingDelivery = props.deliveryCheck !== undefined;
  const previous = () =>
    setPaging(({ history }) => ({ offset: history.at(-1) ?? 0, history: history.slice(0, -1) }));
  const firstPage = () => setPaging({ offset: 0, history: [] });
  const [editingId, setEditingId] = useState<string | null>(null);
  const total = replies.status === "ready" ? replies.data.total : props.replyCount;
  const { notices, onShown } = props;
  const items = replies.status === "ready" ? replies.data.items : undefined;
  // The email receipt can be uncertain even when the site update committed.
  useEffect(() => {
    if (!items || !notices.size) return;
    for (const reply of items) {
      if (reply.shownOnSite && notices.has(reply.id)) onShown(reply.id);
    }
  }, [items, notices, onShown]);
  const noticeFor = (id: string) => {
    const message = notices.get(id);
    return message ? (
      <p key={id} role="alert" data-reply-notice={id} className="text-sm text-ds-warning">
        {message}
      </p>
    ) : null;
  };
  return (
    <div className="min-w-0 space-y-2" data-reply-history="">
      <p className="text-xs text-ds-muted tabular-nums">
        {total} {total === 1 ? "reply" : "replies"}
      </p>
      {checkingDelivery && (
        <>
          <p role="status" className="text-xs text-ds-muted">
            {replies.refreshing
              ? "Refreshing reply history…"
              : replies.stale || replies.status === "error"
                ? "Reply history may be out of date. Refresh before checking delivery."
                : "Newest replies appear last. Check email delivery separately."}
          </p>
          <Button size="sm" variant="secondary" disabled={replies.refreshing} onClick={reload}>
            Refresh history
          </Button>
        </>
      )}
      {Array.from(notices.keys(), (id) =>
        items?.some((item) => item.id === id) ? null : noticeFor(id),
      )}
      <ResourceView resource={replies} label="replies">
        {(page) => (
          <>
            <ul className="min-w-0 space-y-2">
              {page.items.map((reply) => (
                <li
                  key={reply.id}
                  data-reply={reply.id}
                  className="min-w-0 space-y-2 rounded-ds-sm bg-ds-subtle p-3 text-sm"
                >
                  {editingId === reply.id ? (
                    <ReplyEditor
                      reviewId={props.reviewId}
                      reply={reply}
                      onClose={() => setEditingId(null)}
                      onSaved={() => {
                        setEditingId(null);
                        replies.reload();
                      }}
                    />
                  ) : (
                    <>
                      <p className="whitespace-pre-wrap [overflow-wrap:anywhere]">{reply.body}</p>
                      {reply.shownOnSite ? null : noticeFor(reply.id)}
                      <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
                        <p className="text-xs text-ds-muted">
                          {formatTime(reply.createdAt)} ·{" "}
                          {reply.shownOnSite ? "Shown on site" : "Not shown on site"}
                          {reply.emailed
                            ? checkingDelivery
                              ? " · Email requested"
                              : reply.emailStatus
                                ? ` · ${emailCaption[reply.emailStatus]}`
                                : reply.emailUnconfirmed
                                  ? " · Email not confirmed"
                                  : " · Email status unavailable"
                            : ""}
                        </p>
                        {reply.emailed ? (
                          <div className="flex min-w-0 flex-wrap items-center gap-2">
                            <p className="text-xs text-ds-muted">Email replies can't be edited</p>
                            {checkingDelivery ||
                            reply.emailUnconfirmed ||
                            reply.emailStatus === "unconfirmed" ||
                            reply.shownOnSite ||
                            !props.reviewPublished ? null : (
                              <ShowOnSite
                                body={reply.body}
                                reviewId={props.reviewId}
                                replyId={reply.id}
                                onShown={() => {
                                  replies.reload();
                                  onShown(reply.id);
                                }}
                              />
                            )}
                          </div>
                        ) : (
                          <Button size="sm" variant="ghost" onClick={() => setEditingId(reply.id)}>
                            Edit
                          </Button>
                        )}
                      </div>
                    </>
                  )}
                </li>
              ))}
            </ul>
            {page.total > page.limit || page.offset > 0 ? (
              <div className="flex min-w-0 flex-wrap items-center justify-between gap-2 text-sm">
                <span className="tabular-nums text-ds-muted">
                  Showing {page.items.length === 0 ? 0 : page.offset + 1} to{" "}
                  {page.offset + page.items.length} of {page.total}
                </span>
                <div className="flex gap-2">
                  <Button
                    size="sm"
                    variant="secondary"
                    disabled={page.offset <= 0}
                    onClick={previous}
                  >
                    Previous
                  </Button>
                  <Button
                    size="sm"
                    variant="secondary"
                    disabled={page.offset + page.limit >= page.total}
                    onClick={() =>
                      setPaging(({ history }) => ({
                        offset: page.offset + Math.max(1, page.limit),
                        history: [...history, page.offset],
                      }))
                    }
                  >
                    Next
                  </Button>
                </div>
              </div>
            ) : null}
          </>
        )}
      </ResourceView>
      {replies.status === "error" ? (
        <OffsetRecovery offset={offset} onPrevious={previous} onFirstPage={firstPage} />
      ) : null}
    </div>
  );
}

/** A shown reply cannot be taken off again, so the first click only asks. */
function ShowOnSite(props: {
  readonly body: string;
  readonly reviewId: string;
  readonly replyId: string;
  readonly onShown: () => void;
}) {
  const { client } = useStudio();
  const [confirming, setConfirming] = useState(false);
  const show = useAction(() => client.showReply(props.reviewId, props.replyId), {
    success: "Reply is on your site. No email was sent.",
    onSuccess: () => {
      setConfirming(false);
      props.onShown();
    },
  });
  return (
    <>
      <Button
        size="sm"
        variant="secondary"
        disabled={show.disabled}
        onClick={() => setConfirming(true)}
      >
        Show on site
      </Button>
      <Dialog
        open={confirming}
        onOpenChange={(open) => {
          if (!show.pending) setConfirming(open);
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Show on site?</DialogTitle>
            <DialogDescription>
              This sends no email. Everyone will be able to read it, and it cannot be taken off
              again on its own.
            </DialogDescription>
          </DialogHeader>
          <blockquote className="text-sm whitespace-pre-wrap [overflow-wrap:anywhere]">
            {props.body}
          </blockquote>
          {contentErrorCopy(show.error)?.map((line) => (
            <p key={line} className="text-ds-danger">
              {line}
            </p>
          ))}
          <DialogFooter>
            {" "}
            <Button
              size="sm"
              variant="ghost"
              disabled={show.pending}
              onClick={() => setConfirming(false)}
            >
              Cancel
            </Button>
            <Button
              size="sm"
              variant="primary"
              disabled={show.disabled}
              onClick={() => void show.run()}
            >
              {show.pending ? "Showing…" : "Show on site"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}

function ReplyEditor(props: {
  readonly reviewId: string;
  readonly reply: { readonly id: string; readonly body: string };
  readonly onClose: () => void;
  readonly onSaved: () => void;
}) {
  const { client } = useStudio();
  const [body, setBody] = useState(props.reply.body);
  const [override, setOverride] = useState(false);
  const lint = lintMerchantReply(body);
  const save = useAction(
    () =>
      client.editReply(props.reviewId, props.reply.id, {
        body: body.trim(),
        ...(override && !lint.clean ? { leadOverride: true } : {}),
      }),
    { success: "Reply updated", onSuccess: props.onSaved },
  );
  const refused = contentErrorCopy(save.error);
  const changed = body.trim() !== "" && body.trim() !== props.reply.body.trim();
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !save.pending) props.onClose();
      }}
    >
      <DialogContent className="max-h-[90dvh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Edit a public reply</DialogTitle>
          <DialogDescription>
            Save changes to the existing reply. No email will be sent.
          </DialogDescription>
        </DialogHeader>
        <div className="min-w-0 space-y-2" data-reply-editor="">
          <Field label="Reply">
            {(id) => (
              <textarea
                id={id}
                rows={4}
                className={inputClass}
                value={body}
                readOnly={save.pending}
                onChange={(event) => {
                  setBody(event.target.value);
                  setOverride(false);
                }}
              />
            )}
          </Field>
          {!lint.clean ? (
            <div className="min-w-0 space-y-2">
              {lint.hits.map((hit) => (
                <p key={hit.rule} className="text-ds-warning">
                  {LINT_COPY[hit.rule]}
                </p>
              ))}
              <label className="flex min-w-0 items-start gap-2 text-ds-foreground">
                <Checkbox
                  checked={override}
                  onCheckedChange={(value) => setOverride(value === true)}
                  aria-label="Save anyway"
                />
                <span>I reviewed this warning and want to save the reply anyway.</span>
              </label>
            </div>
          ) : null}
          {refused ? (
            <div role="alert" data-reply-edit-error="" className="min-w-0 space-y-1">
              {refused.map((line) => (
                <p key={line} className="text-ds-danger">
                  {line}
                </p>
              ))}
            </div>
          ) : null}
          <DialogFooter>
            {" "}
            <Button size="sm" variant="ghost" disabled={save.pending} onClick={props.onClose}>
              Cancel
            </Button>
            <Button
              size="sm"
              variant="primary"
              disabled={!changed || (!lint.clean && !override) || save.disabled}
              onClick={() => void save.run()}
            >
              {save.pending ? "Saving…" : "Save edit"}
            </Button>
          </DialogFooter>
        </div>
      </DialogContent>
    </Dialog>
  );
}

/** A reply whose sending ended without an answer. The server may have stored and emailed it. */
interface OpenReply {
  readonly id: string;
  readonly commandId: string;
  readonly reviewId: string;
  readonly text: string;
  readonly to: string | null;
}

function changedEmailWarning(attempts: readonly OpenReply[], text: string, to: string | null) {
  const last = attempts.findLast((attempt) => attempt.to !== null);
  if (!last || !text || !to) return "An earlier email may have arrived.";
  if (last.to !== to) {
    return last.text === text ? "The address changed." : "The text and address changed.";
  }
  return "The text changed.";
}

type AiReview = "manual" | "stale" | { readonly source: ReplySource; readonly checked: boolean };

function refusedReplySource(error: unknown): boolean {
  if (!(error instanceof ReviewsAdminApiError)) return false;
  const detail = error.detail as { readonly reason?: unknown } | null;
  return (
    (error.status === 409 && error.code === "stale_revision") ||
    (error.status === 404 && error.code === "not_found") ||
    (error.status === 409 &&
      error.code === "illegal_transition" &&
      detail?.reason === "tenant_inactive") ||
    (error.status === 422 &&
      error.code === "invalid_content" &&
      detail?.reason === "personal_info_redacted")
  );
}

// Navigation aids only. A match says nothing about the truth of the claim.
const DRAFT_TERMS = [
  [
    "Find refund",
    /(?<!\p{L})(?:refund(?:s|ed|ing)?|reembolsos?|reembolsamos|reembolsad[oa]s?|reembolsaremos)(?!\p{L})/iu,
  ],
  [
    "Find replacement",
    /(?<!\p{L})(?:replacements?|replaced|reemplazos?|repuestos?|sustituci[oó]n)(?!\p{L})/iu,
  ],
  [
    "Find delivery",
    /(?<!\p{L})(?:deliver(?:y|ed|ies|ing)?|ship(?:ped|ping|ments?)?|arriv(?:e|es|ed|al)|env[ií]os?|enviamos|enviad[oa]s?|entrega(?:s|mos|d[oa]s?)?|llegar[áa]n?)(?!\p{L})/iu,
  ],
] as const;

export function ReplyComposer(props: {
  readonly footer?: HTMLDivElement | null | undefined;
  readonly history?: React.ReactNode;
  readonly onReadyChange?: (ready: boolean) => void;
  readonly onPosted?: () => void;
  readonly item: DecidedItem;
  readonly autoFocus?: boolean;
  readonly sourceUnavailable?: boolean;
}) {
  const { client, invalidate, notify } = useStudio();
  const [body, setBody] = useState("");
  const posted = useRef(false);
  useEffect(() => {
    if (posted.current && !body) {
      posted.current = false;
      props.onPosted?.();
    }
  }, [body, props.onPosted]);
  const [privateDraft, setPrivateDraft] = useState(false);
  const [publicChoice, setShownOnSite] = useState<boolean | null>(null);
  const shownOnSite = publicChoice ?? !props.item.unconfirmedEmail;
  // Once a warning removes the public default, refreshing history must not restore it.
  useEffect(() => {
    if (props.item.unconfirmedEmail) setShownOnSite((choice) => choice ?? false);
  }, [props.item.unconfirmedEmail]);
  const [emailed, setEmailed] = useState(false);
  const [recipientEmail, setRecipientEmail] = useState("");
  const [override, setOverride] = useState(false);
  const [aiReview, setAiReview] = useState<AiReview>("manual");
  const [historyCheck, setHistoryCheck] = useState(0);
  const [hasPosted, setHasPosted] = useState(false);
  const [notices, setNotices] = useState<ReadonlyMap<string, string>>(() => new Map());
  const clearNotice = useCallback((replyId: string) => {
    setNotices((current) => {
      if (!current.has(replyId)) return current;
      const next = new Map(current);
      next.delete(replyId);
      return next;
    });
  }, []);
  const [openReplies, setOpenReplies] = useState<readonly OpenReply[]>([]);

  const editor = useRef<HTMLTextAreaElement>(null);
  const bodyRef = useRef(body);
  bodyRef.current = body;
  const submittedRef = useRef("");
  const commandId = useRef<{ reviewId: string; id: string } | null>(null);
  const draftSeqRef = useRef(0);
  const sourceUnavailable = props.sourceUnavailable === true;

  useEffect(() => {
    draftSeqRef.current++;
    setAiReview((current) => (current === "manual" ? current : "stale"));
  }, [
    props.item.id,
    props.item.decision.id,
    props.item.revisionN,
    props.item.title,
    props.item.body,
    props.item.state,
  ]);

  useEffect(() => {
    draftSeqRef.current++;
    setAiReview((current) =>
      typeof current === "object" && current.checked ? { ...current, checked: false } : current,
    );
  }, [sourceUnavailable]);

  const lint = lintMerchantReply(body);
  const stale =
    aiReview === "stale" ||
    (typeof aiReview === "object" &&
      (aiReview.source.revision !== props.item.revisionN ||
        aiReview.source.decisionId !== props.item.decision.id));
  const reviewed =
    aiReview === "manual" ||
    (typeof aiReview === "object" && aiReview.checked && !sourceUnavailable && !stale);
  const emailOk = !emailed || /^\S+@\S+\.\S+$/.test(recipientEmail.trim());
  const showEmailError = !emailOk && recipientEmail.length > 0;
  const canSend =
    (!privateDraft || (!shownOnSite && emailed)) &&
    body.trim() !== "" &&
    (shownOnSite || emailed) &&
    emailOk &&
    (lint.clean || override) &&
    reviewed;

  const { onReadyChange } = props;
  useEffect(() => onReadyChange?.(canSend), [canSend, onReadyChange]);

  function finishCommand() {
    commandId.current = null;
    setHistoryCheck(0);
  }

  function releaseDestination() {
    // A public choice belongs to one draft. Never switch a private draft to public on clear.
    setShownOnSite(shownOnSite && !props.item.unconfirmedEmail ? null : false);
  }

  function clearDraft() {
    releaseDestination();
    finishCommand();
    setBody("");
    setRecipientEmail("");
    setPrivateDraft(false);
    setOverride(false);
    setAiReview("manual");
  }

  function handleReplyError(error: unknown, attempt?: "first" | "retry"): never {
    // A definitive refusal cannot rule out delivery on an earlier attempt.
    if (refusedReplySource(error)) {
      if (attempt === "first") finishCommand();
      setAiReview((current) => (current === "manual" ? current : "stale"));
      invalidate();
    } else if (attempt && isAnswerAboutReply(error)) {
      finishCommand();
    } else if (attempt) {
      if (
        attempt === "first" &&
        error instanceof ReviewsAdminApiError &&
        error.status === 422 &&
        error.code === "invalid_content"
      ) {
        // The service validates the text and recipient before saving or sending.
        finishCommand();
      } else {
        setHistoryCheck((previous) => previous + 1);
        if (emailed) invalidate();
      }
    }
    throw error;
  }

  const reviewId = props.item.id;
  const text = body.trim();
  const to = emailed ? recipientEmail.trim() : null;
  const openHere = openReplies.filter((open) => open.reviewId === reviewId);
  // Sent again unchanged, it is the same reply to the server, which emails it once.
  const same = openHere.find((open) => open.text === text && open.to === to);
  const mayEmailTwice =
    emailed && text !== "" && !same && openHere.some((open) => open.to !== null);

  const send = useAction(
    async () => {
      if (!canSend) throw new Error("The reply is not ready to send.");
      submittedRef.current = body;
      // Pin the chosen destination across a retry, even if history refreshes mid-request.
      setShownOnSite(shownOnSite);
      // An email-only attempt stays private even when its response is lost.
      if (emailed && !shownOnSite) setPrivateDraft(true);
      const current = commandId.current?.reviewId === reviewId ? commandId.current.id : undefined;
      const firstSend = !same && !current;
      const id = same?.id ?? crypto.randomUUID();
      const command = same?.commandId ?? current ?? crypto.randomUUID();
      commandId.current = { reviewId, id: command };
      const others = openReplies.filter((open) => open.id !== id);
      const attempt = { id, reviewId, text, to, commandId: command };
      try {
        const reply = await client.postReply(reviewId, {
          replyId: id,
          commandId: command,
          ...(typeof aiReview === "object" ? { expectedSource: aiReview.source } : {}),
          body: text,
          shownOnSite,
          emailed,
          ...(to === null ? {} : { recipientEmail: to }),
          ...(override && !lint.clean ? { leadOverride: true } : {}),
        });
        const emailSure = to !== null && !reply.emailUnconfirmed;
        setOpenReplies([
          ...others.filter((open) => open.reviewId !== reviewId || !emailSure),
          ...(reply.emailUnconfirmed ? [attempt] : []),
        ]);
        return reply;
      } catch (error) {
        const closed = same ? isAnswerAboutReply(error) : isDefiniteWriteRejection(error);
        setOpenReplies(closed ? others : [...others, attempt]);
        return handleReplyError(error, firstSend ? "first" : "retry");
      }
    },
    {
      onSuccess: (reply) => {
        const postedPublicly =
          reply.shownOnSite && !reply.notice && !reply.emailed && !reply.emailUnconfirmed;
        notify({
          tone: postedPublicly ? "ink" : "ok",
          title: postedPublicly
            ? `Your reply to ${props.item.authorDisplayName || "the buyer"} is posted`
            : reply.emailUnconfirmed
              ? "Reply saved. We could not confirm the email."
              : reply.notice
                ? "Check the reply and email status."
                : "Reply saved",
        });
        setHasPosted(true);
        const message = reply.notice;
        if (message) setNotices((current) => new Map(current).set(reply.id, message));
        else clearNotice(reply.id);
        if (reply.emailUnconfirmed) {
          setHistoryCheck((previous) => previous + 1);
          return;
        }
        if (bodyRef.current === submittedRef.current) {
          posted.current = reply.shownOnSite && !reply.notice && !reply.emailed;
          clearDraft();
        } else finishCommand();
      },
    },
  );
  const draft = useAction(
    async () => {
      const requestId = ++draftSeqRef.current;
      const bodyAtStart = bodyRef.current;
      const source = { revision: props.item.revisionN, decisionId: props.item.decision.id };
      const { draftBody } = await client
        .draftAiReply(props.item.id, source)
        .catch(handleReplyError);
      return {
        draftBody,
        source,
        fresh: () => requestId === draftSeqRef.current && bodyRef.current === bodyAtStart,
      };
    },
    {
      invalidate: false,
      errorShownInline: (error) => !(error instanceof ReviewsAdminApiError) || error.status >= 500,
      success: ({ fresh }) =>
        fresh()
          ? "Assistant draft added. Review it before sending."
          : "Assistant draft discarded because the review or reply changed.",
      onSuccess: ({ draftBody, source, fresh }) => {
        if (!fresh()) return;
        setBody(draftBody);
        setAiReview({ source, checked: false });
        setOverride(false);
      },
    },
  );

  // The action clears its last error as soon as a retry starts. Delivery is still uncertain.
  const checkDelivery = historyCheck > 0;
  const emailInDoubt =
    props.item.unconfirmedEmail ||
    (checkDelivery && openHere.some((attempt) => attempt.to !== null));
  const emailNoteId = useId();
  const showEmailNote = !!props.footer && emailed;
  const warnBeforeEmail = emailInDoubt || mayEmailTwice;
  const privacyNote =
    emailed && !shownOnSite && warnBeforeEmail
      ? "Private email does not hide earlier public replies."
      : null;
  const submit = (
    <>
      <Button
        size="sm"
        aria-describedby={showEmailNote ? emailNoteId : undefined}
        variant={canSend && !draft.pending && !emailInDoubt ? "primary" : "secondary"}
        disabled={!canSend || send.disabled || draft.pending}
        onClick={() => void send.run()}
      >
        {send.pending
          ? "Sending…"
          : shownOnSite && emailed
            ? "Post and email"
            : emailed
              ? "Send email"
              : "Post reply"}
      </Button>
      {aiReview !== "manual" && (
        <Button
          size="sm"
          variant="ghost"
          disabled={send.pending || draft.pending}
          onClick={clearDraft}
        >
          Discard draft
        </Button>
      )}
    </>
  );
  return (
    <ReviewSection
      title="Reply to this review"
      description="Keep replies factual. Avoid legal threats, personal accusations, or offers to change a review."
    >
      {emailInDoubt && (
        <div className="space-y-2">
          <p role="status" className="text-sm text-ds-warning">
            <strong>Delivery unconfirmed.</strong> An earlier email for this review may have gone
            through. Check delivery before sending another reply.
          </p>
          <Button size="sm" variant="secondary" onClick={() => invalidate()}>
            Refresh email status
          </Button>
        </div>
      )}
      {props.item.replyCount > 0 || hasPosted || checkDelivery ? (
        <ReplyHistory
          reviewId={props.item.id}
          replyCount={props.item.replyCount}
          deliveryCheck={checkDelivery ? historyCheck : undefined}
          reviewPublished={props.item.state === "published"}
          notices={notices}
          onShown={clearNotice}
        />
      ) : null}

      <TeamReplies
        disabled={send.disabled || draft.disabled}
        hasBody={body !== "" || aiReview !== "manual"}
        insert={(t) => {
          if (bodyRef.current !== "" || aiReview !== "manual" || draft.disabled || send.disabled)
            return;
          draftSeqRef.current++;
          const personal = t.channel === "private";
          setBody(t.body);
          setOverride(false);
          setPrivateDraft(personal);
          setRecipientEmail("");
          setShownOnSite(!personal);
          setEmailed(personal);
        }}
      />
      {privateDraft && (
        <p role="status" className="text-sm">
          Private email only.{" "}
          {aiReview === "manual" ? "Clear the draft" : "Discard the Assistant draft"} to change
          destinations.
        </p>
      )}
      <DraftGuard dirty={body !== "" || recipientEmail !== ""} discard={clearDraft} />
      <div>
        <Button
          size="sm"
          variant="secondary"
          disabled={sourceUnavailable || privateDraft || draft.disabled || send.pending}
          onClick={() => void draft.run()}
        >
          {draft.pending ? "Drafting…" : "Draft reply"}
        </Button>
      </div>
      <Field label="Reply">
        {(id) => (
          <textarea
            ref={editor}
            key={aiReview === "manual" ? "manual" : "ai"}
            id={id}
            rows={5}
            autoFocus={props.autoFocus === true}
            className={inputClass}
            value={body}
            readOnly={send.pending || draft.pending}
            dir="auto"
            onChange={(event) => {
              draftSeqRef.current++;
              setBody(event.target.value);
              if (event.target.value === "" && aiReview === "manual") {
                finishCommand();
                releaseDestination();
                setPrivateDraft(false);
                setRecipientEmail("");
              } else if (typeof aiReview === "object" && aiReview.checked) {
                setAiReview({ ...aiReview, checked: false });
              }
              setOverride(false);
            }}
          />
        )}
      </Field>
      {checkDelivery ? (
        <p role="alert" className="text-sm text-ds-warning">
          Check delivery and reply history before clearing this draft. The last attempt may have
          succeeded.
        </p>
      ) : null}
      {sourceUnavailable && (
        <p role="status" className="text-sm">
          Assistant replies are paused until the latest review is available.
        </p>
      )}
      {aiReview !== "manual" ? (
        <div className="min-w-0 space-y-2 rounded-ds-sm border border-ds-line bg-ds-subtle p-3 text-sm">
          <Badge tone="agent">Assistant draft, review before sending</Badge>
          <p>
            Check refunds, replacements and delivery promises against your records. Remove anything
            you can’t confirm.
          </p>
          {!stale && !sourceUnavailable && (
            <div className="flex flex-wrap gap-2 empty:hidden">
              <span className="text-[13px] text-ds-muted">Find words in this draft</span>
              {DRAFT_TERMS.map(([label, pattern]) => {
                if (!pattern.test(body)) return null;
                return (
                  <Button
                    key={label}
                    size="sm"
                    variant="ghost"
                    type="button"
                    disabled={send.pending || draft.pending}
                    onClick={() => {
                      const field = editor.current;
                      if (!field) return;
                      // The textarea normalizes CR and CRLF to LF. Its offsets
                      // can differ from those of the provider's original draft.
                      const match = pattern.exec(field.value);
                      if (!match) return;
                      field.focus();
                      field.setSelectionRange(match.index, match.index + match[0].length);
                    }}
                  >
                    {label}
                  </Button>
                );
              })}
            </div>
          )}
          {stale && (
            <p role="alert">
              The review changed.{" "}
              {privateDraft
                ? "Discard this draft to start over."
                : "Generate a new draft or discard this one."}
            </p>
          )}
          {!sourceUnavailable && !stale && (
            <details>
              <summary className="cursor-pointer font-medium">Compare with the review</summary>
              {props.item.title && (
                <p dir="auto" className="mt-2 font-medium [overflow-wrap:anywhere]">
                  {props.item.title}
                </p>
              )}
              <p dir="auto" className="whitespace-pre-wrap [overflow-wrap:anywhere]">
                {props.item.body || "No written review."}
              </p>
            </details>
          )}
          <label className="flex min-w-0 items-start gap-2 text-ds-foreground">
            <Checkbox
              checked={
                typeof aiReview === "object" && aiReview.checked && !stale && !sourceUnavailable
              }
              disabled={stale || sourceUnavailable || send.pending || draft.pending || !body.trim()}
              onCheckedChange={(value) =>
                setAiReview((current) =>
                  typeof current === "object" ? { ...current, checked: value === true } : current,
                )
              }
            />
            <span>I checked this reply against the review and our records.</span>
          </label>
        </div>
      ) : null}
      <div
        className={`flex min-w-0 flex-wrap gap-x-6 gap-y-3 ${draft.pending ? "text-[13px] leading-[18px] text-ds-muted" : "text-sm"}`}
      >
        <label className="flex items-center gap-2">
          <Checkbox
            checked={shownOnSite}
            disabled={privateDraft || send.pending}
            onCheckedChange={(v) => setShownOnSite(v === true)}
            aria-label="Show publicly on site"
          />
          Show under the review
        </label>
        <label className="flex items-center gap-2">
          <Checkbox
            checked={emailed}
            disabled={privateDraft || send.pending}
            onCheckedChange={(enabled) => {
              setEmailed(enabled === true);
              if (enabled) setShownOnSite(false);
            }}
            aria-label="Email privately to buyer"
          />
          Email it privately to the buyer
        </label>
      </div>
      {emailed ? (
        <Field label="Buyer email" error={showEmailError ? "Enter a valid email address." : null}>
          {(id) => (
            <input
              id={id}
              type="email"
              autoComplete="off"
              aria-invalid={showEmailError}
              className={`${inputClass} scroll-my-32 aria-invalid:border-ds-danger aria-invalid:focus-visible:outline-ds-danger`}
              readOnly={send.pending}
              value={recipientEmail}
              onChange={(event) => setRecipientEmail(event.target.value)}
            />
          )}
        </Field>
      ) : null}

      {!lint.clean ? (
        <>
          <div
            role="alert"
            data-reply-lint=""
            className="min-w-0 space-y-2 rounded-ds-sm border border-ds-line bg-ds-subtle p-3 text-[0.8125rem] leading-[1.125rem]"
          >
            <p className="text-ds-muted">
              <TriangleAlert aria-hidden className="inline size-4 text-ds-warning" />{" "}
              <strong className="font-semibold text-ds-foreground">
                Check the reply before sending
              </strong>{" "}
              Only a lead can override a false alarm. Do not send an offer to change a review.
            </p>
            {lint.hits.map((hit) => (
              <p key={hit.rule} className="text-ds-warning">
                {LINT_COPY[hit.rule]}
              </p>
            ))}
          </div>
          <label className="flex min-w-0 items-start gap-2 text-ds-foreground">
            <Checkbox
              checked={override}
              onCheckedChange={(value) => setOverride(value === true)}
              aria-label="Send anyway"
            />
            <span className="text-[0.8125rem] leading-[1.125rem] text-ds-muted">Send anyway</span>
          </label>
        </>
      ) : null}

      <p className="text-[13px] leading-[18px] text-ds-muted" role="status">
        {shownOnSite
          ? emailed
            ? "Visible publicly and emailed to the buyer."
            : "Visible publicly on the storefront"
          : emailed
            ? "Private email to the buyer only"
            : "Choose where to send this reply"}
        {!props.footer && privacyNote && `. ${privacyNote}`}
      </p>
      {contentErrorCopy(send.error)?.map((line) => (
        <p key={line} role="alert" className="text-sm text-ds-danger">
          {line}
        </p>
      ))}
      {mayEmailTwice && !send.pending ? (
        <p role="alert" className="text-sm text-ds-warning">
          We do not know if your last email reached the buyer, and you changed the reply since. The
          buyer may get two emails if you send this one.
        </p>
      ) : null}

      {draft.error &&
      (!(draft.error instanceof ReviewsAdminApiError) || draft.error.status >= 500) ? (
        <p
          role="alert"
          className="rounded-ds-md border border-ds-line bg-ds-subtle p-3 text-[0.8125rem] text-ds-muted"
        >
          <TriangleAlert className="inline size-4 text-ds-warning" aria-hidden />{" "}
          <strong className="text-sm font-medium text-ds-foreground">
            Could not draft a reply.
          </strong>{" "}
          Your text is still here. Try again or write your reply.
        </p>
      ) : null}
      {props.history}
      {props.footer
        ? createPortal(
            <>
              {showEmailNote && (
                <p
                  id={emailNoteId}
                  className={`basis-full text-[13px] leading-[18px] ${warnBeforeEmail ? "text-ds-warning" : "text-ds-muted"}`}
                >
                  <strong>
                    {shownOnSite
                      ? "Public post and email."
                      : privacyNote
                        ? "Private email selected."
                        : "Private email only."}
                  </strong>
                  {warnBeforeEmail && (
                    <>
                      {" "}
                      Delivery unconfirmed.{" "}
                      {same
                        ? "Sending again retries the same reply."
                        : `${changedEmailWarning(openHere, text, to)} You could send two emails.`}{" "}
                      {privacyNote && `${privacyNote} `}
                      {emailInDoubt ? "Use Refresh email status above." : "Check delivery first."}
                    </>
                  )}
                </p>
              )}
              {submit}
            </>,
            props.footer,
          )
        : submit}
    </ReviewSection>
  );
}

type TranslateOutcome =
  | { readonly kind: "result"; readonly result: AdminTranslateReviewResult }
  | { readonly kind: "failure"; readonly message: string; readonly final: boolean };

function translateFailure(error: unknown): TranslateOutcome | null {
  if (!(error instanceof ReviewsAdminApiError)) return null;
  if (error.status === 404)
    return { kind: "failure", message: "AI translation is not set up.", final: true };
  if (error.status === 429) {
    const seconds =
      typeof error.detail === "object" && error.detail !== null
        ? (error.detail as { retryAfterSec?: unknown }).retryAfterSec
        : undefined;
    const wait =
      typeof seconds === "number" && Number.isFinite(seconds) && seconds > 0
        ? `Try again in ${Math.ceil(seconds)} ${Math.ceil(seconds) === 1 ? "second" : "seconds"}.`
        : "Try again later or read the original.";
    return { kind: "failure", message: `Translation limit reached. ${wait}`, final: false };
  }
  if (error.status === 502)
    return {
      kind: "failure",
      message: "Translation failed. Nothing was saved. Try again in a moment.",
      final: false,
    };
  return null;
}

/** Moderator tool: translate one review into a chosen language. The original stays on screen above. */
export function TranslateReview(props: {
  readonly item: DecidedItem;
  readonly onShowOriginal: () => void;
}) {
  const { client } = useStudio();
  const [targetLang, setTargetLang] = useState<Locale>(DEFAULT_LOCALE);
  const [outcome, setOutcome] = useState<TranslateOutcome | null>(null);
  const translate = useAction(
    async (lang: Locale): Promise<TranslateOutcome> => {
      try {
        return { kind: "result", result: await client.translateReview(props.item.id, lang) };
      } catch (caught) {
        // Plan, session and network errors fall through to the shared error notice.
        const known = translateFailure(caught);
        if (known) return known;
        throw caught;
      }
    },
    { invalidate: false, onSuccess: setOutcome },
  );
  const result = outcome?.kind === "result" ? outcome.result : null;
  const unavailable = outcome?.kind === "failure" && outcome.final;

  return (
    <ReviewSection
      title={props.item.title || "Translate"}
      description="Read the machine translation here. The original review stays on your site."
    >
      {unavailable ? (
        <p role="status" data-translate-status="" className="text-sm text-ds-muted">
          {outcome.message}
        </p>
      ) : (
        <>
          <Field label="Translate into">
            {(id) => (
              <select
                id={id}
                className={`${inputClass} sm:max-w-64`}
                value={targetLang}
                disabled={translate.pending}
                onChange={(event) => {
                  setOutcome(null);
                  setTargetLang(event.currentTarget.value as Locale);
                }}
              >
                {LOCALE_OPTIONS.map((option) => (
                  <option key={option.code} value={option.code}>
                    {languageDisplayName(option.code, "en")}
                  </option>
                ))}
              </select>
            )}
          </Field>
          {translate.pending ? (
            <p role="status" className="text-[13px] text-ds-muted">
              Translating…
            </p>
          ) : null}
          {outcome?.kind === "failure" ? (
            <div className="space-y-2">
              <p dir="auto" className="whitespace-pre-wrap text-sm [overflow-wrap:anywhere]">
                {props.item.body}
              </p>
              <p
                role="alert"
                data-translate-status=""
                className="rounded-ds-md border border-ds-line bg-ds-subtle p-3 text-[0.8125rem] text-ds-muted"
              >
                <TriangleAlert aria-hidden className="inline size-4 text-ds-danger" />{" "}
                <strong className="text-sm font-medium text-ds-foreground">
                  {outcome.message.split(". ")[0]}.
                </strong>{" "}
                {outcome.message.split(". ").slice(1).join(". ")}
              </p>
            </div>
          ) : null}
        </>
      )}
      {result?.status === "same_language" ? (
        <p data-translate-status="" className="text-sm text-ds-muted">
          This review is already in {languageDisplayName(result.sourceLang, "en")}.
        </p>
      ) : null}
      {!unavailable && result?.status !== "translated" ? (
        <div>
          <Button
            size="sm"
            variant="secondary"
            disabled={translate.disabled}
            onClick={() => void translate.run(targetLang)}
          >
            Translate
          </Button>
        </div>
      ) : null}
      {result?.status === "translated" ? (
        <div
          data-translation=""
          className="min-w-0 space-y-2 rounded-ds-sm border border-ds-line bg-ds-subtle p-3 text-sm"
        >
          <Badge tone="agent">
            Machine-translated from {languageDisplayName(result.translation.translatedFrom, "en")}
          </Badge>
          {result.translation.title ? (
            <p className="font-medium text-ds-foreground [overflow-wrap:anywhere]">
              {result.translation.title}
            </p>
          ) : null}
          <p className="whitespace-pre-wrap text-ds-foreground [overflow-wrap:anywhere]">
            {result.translation.body}
          </p>
          <p className="text-xs text-ds-muted">
            Translated into {languageDisplayName(result.translation.translatedTo, "en")}. The
            original review stays above.
          </p>
          <Button
            size="sm"
            variant="secondary"
            onClick={() => {
              setOutcome(null);
              props.onShowOriginal();
            }}
          >
            Show original
          </Button>
        </div>
      ) : null}
    </ReviewSection>
  );
}

const AFFILIATION_LABELS: Readonly<Record<AdminAffiliation, string>> = {
  none: "No connection to the store",
  employee: "Store employee",
  affiliated: "Affiliated with the store",
};

export type MetadataHold = "refreshing" | "unavailable";

export interface MetadataFetchGen {
  readonly current: () => number;
  readonly settled: number;
}

/** Any other refusal of a repeat, such as an expired sign-in, leaves the first try in doubt. */
function isAnswerAboutReply(error: unknown): boolean {
  if (!(error instanceof ReviewsAdminApiError)) return false;
  const reason = (error.detail as { readonly reason?: unknown } | null)?.reason;
  return reason === "reply_not_delivered" || reason === "reply_id_taken";
}

function isDefiniteWriteRejection(error: unknown): boolean {
  return (
    error instanceof ReviewsAdminApiError &&
    error.status >= 400 &&
    error.status < 500 &&
    error.status !== 408
  );
}

export function AffiliationForm(props: {
  readonly item: DecidedItem;
  readonly hold?: MetadataHold | null;
  readonly listFetchGen?: MetadataFetchGen | undefined;
  readonly onWriteStart?: ((reviewId: string) => void) | undefined;
  readonly onWriteEnd?: ((reviewId: string, outcome: MetaWriteOutcome) => void) | undefined;
}) {
  const { client } = useStudio();
  const hold = props.hold ?? null;
  const blocked = hold !== null;
  const [acknowledged, setAcknowledged] = useState<{
    readonly superseded: ReadonlySet<AdminAffiliation>;
    readonly value: AdminAffiliation;
    readonly retireAtSettled: number | null;
  } | null>(null);
  const [draft, setDraft] = useState<{
    readonly base: AdminAffiliation;
    readonly value: AdminAffiliation;
  } | null>(null);
  const [reason, setReason] = useState("");
  const settledGen = props.listFetchGen?.settled ?? null;
  const ackRetired =
    acknowledged !== null &&
    acknowledged.retireAtSettled !== null &&
    settledGen !== null &&
    settledGen >= acknowledged.retireAtSettled;
  useEffect(() => {
    if (acknowledged !== null && (ackRetired || props.item.affiliation === acknowledged.value)) {
      setAcknowledged(null);
    }
  }, [ackRetired, acknowledged, props.item.affiliation]);
  const activeAck =
    acknowledged !== null &&
    !ackRetired &&
    props.item.affiliation !== acknowledged.value &&
    acknowledged.superseded.has(props.item.affiliation)
      ? acknowledged
      : null;
  const serverAffiliation = activeAck ? activeAck.value : props.item.affiliation;
  const affiliation = draft === null ? serverAffiliation : draft.value;
  const stale = draft !== null && draft.base !== serverAffiliation;
  const unchanged = affiliation === serverAffiliation;
  const latestRef = useRef({
    prop: props.item.affiliation,
    affiliation,
    reason,
    currentFetchId: props.listFetchGen?.current ?? null,
    settledGen,
  });
  latestRef.current = {
    prop: props.item.affiliation,
    affiliation,
    reason,
    currentFetchId: props.listFetchGen?.current ?? null,
    settledGen,
  };
  const inFlightRef = useRef(false);
  const submittedRef = useRef<{
    readonly propAtStart: AdminAffiliation;
    readonly supersededAtStart: ReadonlySet<AdminAffiliation>;
    readonly affiliation: AdminAffiliation;
    readonly reason: string;
  } | null>(null);
  const save = useAction(
    async () => {
      inFlightRef.current = true;
      props.onWriteStart?.(props.item.id);
      submittedRef.current = {
        propAtStart: props.item.affiliation,
        supersededAtStart: new Set([
          ...(activeAck?.superseded ?? []),
          props.item.affiliation,
          serverAffiliation,
        ]),
        affiliation,
        reason,
      };
      let outcome: MetaWriteOutcome = "indeterminate";
      try {
        const result = await client.setReviewAffiliation(props.item.id, {
          affiliation,
          reason: reason.trim(),
          commandId: crypto.randomUUID(),
        });
        outcome = "ok";
        return result;
      } catch (caught) {
        if (isDefiniteWriteRejection(caught)) outcome = "rejected";
        throw caught;
      } finally {
        inFlightRef.current = false;
        props.onWriteEnd?.(props.item.id, outcome);
      }
    },
    {
      success: "Insider status saved",
      onSuccess: (result) => {
        const submitted = submittedRef.current;
        if (submitted === null) return;
        const retireAtSettled =
          latestRef.current.currentFetchId !== null ? latestRef.current.currentFetchId() + 1 : null;
        setAcknowledged((prev) => {
          const livePrev =
            prev !== null &&
            (prev.retireAtSettled === null ||
              latestRef.current.settledGen === null ||
              latestRef.current.settledGen < prev.retireAtSettled)
              ? prev
              : null;
          const superseded = new Set<AdminAffiliation>(livePrev?.superseded);
          for (const entry of submitted.supersededAtStart) superseded.add(entry);
          if (livePrev !== null) superseded.add(livePrev.value);
          return { superseded, value: result.affiliation, retireAtSettled };
        });
        if (latestRef.current.affiliation === submitted.affiliation) {
          setDraft(null);
        } else if (
          latestRef.current.prop === submitted.propAtStart ||
          submitted.supersededAtStart.has(latestRef.current.prop) ||
          latestRef.current.prop === result.affiliation
        ) {
          setDraft((current) =>
            current === null ? null : { base: result.affiliation, value: current.value },
          );
        }
        if (latestRef.current.reason === submitted.reason) setReason("");
      },
    },
  );
  const editingLocked = blocked || save.pending;
  return (
    <ReviewSection
      title="Staff or insider disclosure"
      description="Disclose reviews from employees or anyone connected to your store."
    >
      {hold === "refreshing" ? (
        <div
          role="alert"
          data-affiliation-refreshing=""
          className="rounded-ds-sm border border-ds-line bg-ds-subtle p-3 text-sm text-ds-foreground"
        >
          Refreshing the latest insider status… Wait for the refresh to finish before saving.
        </div>
      ) : hold === "unavailable" ? (
        <div
          role="alert"
          data-affiliation-unavailable=""
          className="rounded-ds-sm border border-ds-line bg-ds-subtle p-3 text-sm text-ds-foreground"
        >
          This review's latest insider status isn't on the current list page. Return it to the list
          before changing it.
        </div>
      ) : stale ? (
        <div
          role="alert"
          data-affiliation-stale=""
          className="flex min-w-0 flex-wrap items-center justify-between gap-2 rounded-ds-sm border border-ds-line bg-ds-subtle p-3 text-sm"
        >
          <p className="min-w-0 text-ds-foreground">
            Insider status changed while you were editing. Load the latest value before saving.
          </p>
          <Button size="sm" variant="secondary" onClick={() => setDraft(null)}>
            Load latest
          </Button>
        </div>
      ) : null}
      <Field label="Connection">
        {(id) => (
          <SelectField
            id={id}
            options={(Object.keys(AFFILIATION_LABELS) as AdminAffiliation[]).map((value) => ({
              value,
              label: AFFILIATION_LABELS[value],
            }))}
            value={affiliation}
            disabled={editingLocked}
            onValueChange={(value) => {
              const next = value as AdminAffiliation;
              setDraft((current) => {
                const base = current?.base ?? serverAffiliation;
                return !inFlightRef.current &&
                  !save.pending &&
                  base === serverAffiliation &&
                  next === serverAffiliation
                  ? null
                  : { base, value: next };
              });
            }}
          />
        )}
      </Field>
      <Field label="Reason for the change" hint="Required. It is kept in the history.">
        {(id) => (
          <textarea
            id={id}
            rows={2}
            className={inputClass}
            value={reason}
            disabled={editingLocked}
            onChange={(event) => setReason(event.target.value)}
          />
        )}
      </Field>
      <Button
        size="sm"
        variant="secondary"
        disabled={blocked || reason.trim() === "" || unchanged || stale || save.disabled}
        onClick={() => void save.run()}
      >
        {save.pending ? "Saving…" : "Save connection"}
      </Button>
    </ReviewSection>
  );
}

interface AttributeRow {
  readonly key: string;
  readonly label: string;
  readonly value: string;
  readonly numericScale?: number;
}

export function attributeRowsIssue(rows: readonly AttributeRow[]): string | null {
  if (rows.length > REVIEW_ATTRIBUTE_LIMITS.maxCount) {
    return `You can add at most ${REVIEW_ATTRIBUTE_LIMITS.maxCount} details.`;
  }
  const seen = new Set<string>();
  for (const row of rows) {
    if (!REVIEW_ATTRIBUTE_LIMITS.keyPattern.test(row.key)) {
      return "Keys start with a lowercase letter or number and use only lowercase letters, numbers, hyphens, and underscores.";
    }
    if (seen.has(row.key)) return "Each key can be used once.";
    seen.add(row.key);
    const label = row.label.trim();
    const value = row.value.trim();
    if (label === "" || value === "") {
      return "Fill in a label and a value for every row.";
    }
    if (label.length > REVIEW_ATTRIBUTE_LIMITS.maxLabelLength) {
      return `Labels can be at most ${REVIEW_ATTRIBUTE_LIMITS.maxLabelLength} characters.`;
    }
    if (value.length > REVIEW_ATTRIBUTE_LIMITS.maxValueLength && !isChoiceList(value)) {
      return `Values can be at most ${REVIEW_ATTRIBUTE_LIMITS.maxValueLength} characters.`;
    }
  }
  try {
    validateReviewAttributes(rawPayloadFromRows(rows));
  } catch (error) {
    if (error instanceof ReviewError) {
      const reason =
        typeof error.detail === "object" && error.detail !== null && "reason" in error.detail
          ? (error.detail as { readonly reason?: unknown }).reason
          : undefined;
      if (reason === "email_not_allowed") return "Buyer details can't include email addresses.";
      return "Buyer details contain unsupported characters or values.";
    }
    throw error;
  }
  return null;
}

const rowsFromAttributes = (
  attrs: readonly {
    readonly attributeKey: string;
    readonly attributeLabel: string;
    readonly valueText: string;
    readonly numericScale?: number | null;
  }[],
): readonly AttributeRow[] =>
  attrs.map((attr) => ({
    key: attr.attributeKey,
    label: attr.attributeLabel,
    value: attr.valueText,
    ...(attr.numericScale === null || attr.numericScale === undefined
      ? {}
      : { numericScale: attr.numericScale }),
  }));

const rawPayloadFromRows = (rows: readonly AttributeRow[]): readonly AdminReviewAttribute[] =>
  rows.map((row) => ({
    attributeKey: row.key,
    attributeLabel: row.label,
    valueText: row.value,
    ...(row.numericScale === undefined ? {} : { numericScale: row.numericScale }),
  }));

const payloadFromRows = (rows: readonly AttributeRow[]): readonly AdminReviewAttribute[] =>
  rows.map((row) => ({
    attributeKey: row.key,
    attributeLabel: row.label.trim(),
    valueText: row.value.trim(),
    ...(row.numericScale === undefined ? {} : { numericScale: row.numericScale }),
  }));

const compareStrings = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

const compareTuples = (
  a: readonly [string, string, string, number | null],
  b: readonly [string, string, string, number | null],
): number =>
  compareStrings(a[0], b[0]) ||
  compareStrings(a[1], b[1]) ||
  compareStrings(a[2], b[2]) ||
  (a[3] ?? -1) - (b[3] ?? -1);

const rawRowsSignature = (rows: readonly AttributeRow[]): string =>
  JSON.stringify(
    rows
      .map((row): readonly [string, string, string, number | null] => [
        row.key,
        row.label,
        row.value,
        row.numericScale ?? null,
      ])
      .toSorted(compareTuples),
  );

const payloadSignature = (rows: readonly AttributeRow[]): string =>
  JSON.stringify(
    payloadFromRows(rows)
      .map((attr): readonly [string, string, string, number | null] => [
        attr.attributeKey,
        attr.attributeLabel,
        attr.valueText,
        attr.numericScale ?? null,
      ])
      .toSorted(compareTuples),
  );

export function AttributesEditor(props: {
  readonly secondary?: boolean;
  readonly item: DecidedItem;
  readonly hold?: MetadataHold | null;
  readonly listFetchGen?: MetadataFetchGen | undefined;
  readonly onWriteStart?: ((reviewId: string) => void) | undefined;
  readonly onWriteEnd?: ((reviewId: string, outcome: MetaWriteOutcome) => void) | undefined;
}) {
  const { client } = useStudio();
  const hold = props.hold ?? null;
  const blocked = hold !== null;
  const propRows = rowsFromAttributes(props.item.attributes);
  const propRawSig = rawRowsSignature(propRows);
  const propPayloadSig = payloadSignature(propRows);
  const [acknowledged, setAcknowledged] = useState<{
    readonly superseded: ReadonlySet<string>;
    readonly rows: readonly AttributeRow[];
    readonly rawSig: string;
    readonly payloadSig: string;
    readonly retireAtSettled: number | null;
  } | null>(null);
  const [draft, setDraft] = useState<{
    readonly base: string;
    readonly rows: readonly AttributeRow[];
  } | null>(null);
  const settledGen = props.listFetchGen?.settled ?? null;
  const ackRetired =
    acknowledged !== null &&
    acknowledged.retireAtSettled !== null &&
    settledGen !== null &&
    settledGen >= acknowledged.retireAtSettled;
  useEffect(() => {
    if (acknowledged !== null && (ackRetired || propRawSig === acknowledged.rawSig)) {
      setAcknowledged(null);
    }
  }, [ackRetired, acknowledged, propRawSig]);
  const activeAck =
    acknowledged !== null &&
    !ackRetired &&
    propRawSig !== acknowledged.rawSig &&
    acknowledged.superseded.has(propRawSig)
      ? acknowledged
      : null;
  const serverRows = activeAck ? activeAck.rows : propRows;
  const serverRawSig = activeAck ? activeAck.rawSig : propRawSig;
  const serverPayloadSig = activeAck ? activeAck.payloadSig : propPayloadSig;
  const rows = draft === null ? serverRows : draft.rows;
  const stale = draft !== null && draft.base !== serverRawSig;
  const unchanged = draft === null || payloadSignature(rows) === serverPayloadSig;
  const issue = attributeRowsIssue(rows);
  const latestRef = useRef({
    propRawSig,
    rawSig: "",
    currentFetchId: props.listFetchGen?.current ?? null,
    settledGen,
  });
  latestRef.current = {
    propRawSig,
    rawSig: rawRowsSignature(rows),
    currentFetchId: props.listFetchGen?.current ?? null,
    settledGen,
  };
  const inFlightRef = useRef(false);
  const submittedRef = useRef<{
    readonly propSigAtStart: string;
    readonly supersededAtStart: ReadonlySet<string>;
    readonly rawSig: string;
  } | null>(null);
  const editRows = (mutate: (current: readonly AttributeRow[]) => readonly AttributeRow[]) =>
    setDraft((current) => {
      const base = current?.base ?? serverRawSig;
      const next = mutate(current?.rows ?? serverRows);
      return !inFlightRef.current &&
        !save.pending &&
        base === serverRawSig &&
        rawRowsSignature(next) === serverRawSig
        ? null
        : { base, rows: next };
    });
  const update = (index: number, patch: Partial<AttributeRow>) =>
    editRows((all) => all.map((row, i) => (i === index ? { ...row, ...patch } : row)));
  const save = useAction(
    async () => {
      const validated = validateReviewAttributes(rawPayloadFromRows(rows));
      inFlightRef.current = true;
      props.onWriteStart?.(props.item.id);
      submittedRef.current = {
        propSigAtStart: propRawSig,
        supersededAtStart: new Set([...(activeAck?.superseded ?? []), propRawSig, serverRawSig]),
        rawSig: rawRowsSignature(rows),
      };
      let outcome: MetaWriteOutcome = "indeterminate";
      try {
        const saved = await client.setReviewAttributes(props.item.id, validated);
        outcome = "ok";
        return saved;
      } catch (caught) {
        if (isDefiniteWriteRejection(caught)) outcome = "rejected";
        throw caught;
      } finally {
        inFlightRef.current = false;
        props.onWriteEnd?.(props.item.id, outcome);
      }
    },
    {
      success: "Buyer details saved",
      onSuccess: (saved) => {
        const submitted = submittedRef.current;
        if (submitted === null) return;
        const ackRows = rowsFromAttributes(saved);
        const ackRawSig = rawRowsSignature(ackRows);
        const ackPayloadSig = payloadSignature(ackRows);
        const retireAtSettled =
          latestRef.current.currentFetchId !== null ? latestRef.current.currentFetchId() + 1 : null;
        setAcknowledged((prev) => {
          const livePrev =
            prev !== null &&
            (prev.retireAtSettled === null ||
              latestRef.current.settledGen === null ||
              latestRef.current.settledGen < prev.retireAtSettled)
              ? prev
              : null;
          const superseded = new Set<string>(livePrev?.superseded);
          for (const entry of submitted.supersededAtStart) superseded.add(entry);
          if (livePrev !== null) superseded.add(livePrev.rawSig);
          return {
            superseded,
            rows: ackRows,
            rawSig: ackRawSig,
            payloadSig: ackPayloadSig,
            retireAtSettled,
          };
        });
        if (latestRef.current.rawSig === submitted.rawSig) {
          setDraft(null);
        } else if (
          latestRef.current.propRawSig === submitted.propSigAtStart ||
          submitted.supersededAtStart.has(latestRef.current.propRawSig) ||
          latestRef.current.propRawSig === ackRawSig
        ) {
          setDraft((current) =>
            current === null ? null : { base: ackRawSig, rows: current.rows },
          );
        }
      },
    },
  );
  const editingLocked = blocked || save.pending;
  return (
    <ReviewSection
      title="Review attributes"
      description="Details such as size or skin type that appear beside the review."
    >
      {hold === "refreshing" ? (
        <div
          role="alert"
          data-attributes-refreshing=""
          className="rounded-ds-sm border border-ds-line bg-ds-subtle p-3 text-sm text-ds-foreground"
        >
          Refreshing the latest buyer details… Wait for the refresh to finish before saving.
        </div>
      ) : hold === "unavailable" ? (
        <div
          role="alert"
          data-attributes-unavailable=""
          className="rounded-ds-sm border border-ds-line bg-ds-subtle p-3 text-sm text-ds-foreground"
        >
          This review's latest buyer details aren't on the current list page. Return it to the list
          before changing them.
        </div>
      ) : stale ? (
        <div
          role="alert"
          data-attributes-stale=""
          className="flex min-w-0 flex-wrap items-center justify-between gap-2 rounded-ds-sm border border-ds-line bg-ds-subtle p-3 text-sm"
        >
          <p className="min-w-0 text-ds-foreground">
            Buyer details changed while you were editing. Load the latest details before saving.
          </p>
          <Button size="sm" variant="secondary" onClick={() => setDraft(null)}>
            Load latest
          </Button>
        </div>
      ) : null}
      {rows.length === 0 ? <p className="text-sm text-ds-muted">No buyer details yet.</p> : null}
      <ul className="min-w-0 space-y-3">
        {rows.map((row, index) => (
          <li
            key={index}
            className="grid min-w-0 gap-2 rounded-ds-sm border border-ds-line p-3 sm:grid-cols-3"
          >
            <Field label="Key">
              {(id) => (
                <input
                  id={id}
                  className={inputClass}
                  value={row.key}
                  disabled={editingLocked}
                  onChange={(event) => update(index, { key: event.target.value })}
                />
              )}
            </Field>
            <Field label="Label">
              {(id) => (
                <input
                  id={id}
                  className={inputClass}
                  value={row.label}
                  disabled={editingLocked}
                  onChange={(event) => update(index, { label: event.target.value })}
                />
              )}
            </Field>
            <Field label="Value">
              {(id) => (
                <input
                  id={id}
                  className={inputClass}
                  value={row.value}
                  disabled={editingLocked}
                  onChange={(event) => update(index, { value: event.target.value })}
                />
              )}
            </Field>
            <div className="sm:col-span-3">
              <Button
                size="sm"
                variant="ghost"
                disabled={editingLocked}
                onClick={() => editRows((all) => all.filter((_, i) => i !== index))}
              >
                Remove row
              </Button>
            </div>
          </li>
        ))}
      </ul>
      {issue !== null && rows.length > 0 ? (
        <p role="alert" className="text-xs text-ds-danger">
          {issue}
        </p>
      ) : null}
      <div className="flex flex-wrap gap-2">
        <Button
          size="sm"
          variant="secondary"
          disabled={editingLocked || rows.length >= REVIEW_ATTRIBUTE_LIMITS.maxCount}
          onClick={() => editRows((all) => [...all, { key: "", label: "", value: "" }])}
        >
          Add attribute
        </Button>
        <Button
          size="sm"
          variant={props.secondary ? "secondary" : "primary"}
          disabled={blocked || issue !== null || unchanged || stale || save.disabled}
          onClick={() => void save.run()}
        >
          {save.pending ? "Saving…" : "Save attributes"}
        </Button>
      </div>
    </ReviewSection>
  );
}
