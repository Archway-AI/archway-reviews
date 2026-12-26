import { Badge, Button } from "@archwayai/ui";
import { useRef, useState } from "react";
import { lintMerchantReply } from "../../../../../../src/domain/reply-lint.ts";
import type { AdminAiSummary, AdminQaQuestion } from "../../../client.ts";
import { useAction, useResource, useStudio } from "../../runtime.tsx";
import { Empty, Field, inputClass, ResourceView, SectionCard, useStoreTime } from "../../ui.tsx";
import { LINT_COPY } from "./content-errors.ts";
import { OffsetRecovery } from "./OffsetRecovery.tsx";
import { AnswerList } from "./QaAnswers.tsx";

export type QaFilter = AdminQaQuestion["state"] | "all";

export const QA_FILTERS: readonly { readonly id: QaFilter; readonly label: string }[] = [
  { id: "all", label: "All" },
  { id: "pending", label: "Pending" },
  { id: "published", label: "Published" },
  { id: "hidden", label: "Hidden" },
];

export const QA_PAGE_SIZE = 50;
/** Mirrors MAX_OFFSET in src/service/qa-and-ai.ts (kept local so the browser bundle skips server code). */
export const QA_MAX_OFFSET = 10_000;

export function qaQueueKey(filter: QaFilter, productId: string, offset = 0): string {
  const product = productId.trim();
  return `listQaQueue:${JSON.stringify({
    state: filter,
    ...(product === "" ? {} : { productId: product }),
    ...(offset > 0 ? { offset } : {}),
  })}`;
}

const STATE_TONES = { pending: "warn", published: "ok", hidden: "neutral" } as const;
const STATE_LABELS = { pending: "Pending", published: "Published", hidden: "Hidden" } as const;

export const AI_REVIEW_NOTE = "Review and edit AI drafts before publishing.";

function MerchantAnswerComposer(props: { readonly question: AdminQaQuestion }) {
  const { client } = useStudio();
  const [body, setBody] = useState("");
  const [name, setName] = useState("");
  const [override, setOverride] = useState(false);
  const bodyRef = useRef(body);
  bodyRef.current = body;
  const submittedRef = useRef("");
  const lint = lintMerchantReply(body);
  const answer = useAction(
    () => {
      submittedRef.current = body;
      return client.answerQuestion(props.question.id, {
        body: body.trim(),
        ...(name.trim() === "" ? {} : { authorDisplayName: name.trim() }),
        ...(override && !lint.clean ? { leadOverride: true } : {}),
      });
    },
    {
      success: "Answer posted",
      onSuccess: () => {
        if (bodyRef.current !== submittedRef.current) return;
        setBody("");
        setOverride(false);
      },
    },
  );
  return (
    <div className="max-w-[70ch] min-w-0 space-y-2 rounded-ds-sm bg-ds-subtle p-3">
      <Field label="Your answer">
        {(id) => (
          <textarea
            id={id}
            rows={3}
            className={inputClass}
            value={body}
            readOnly={answer.pending}
            onChange={(event) => {
              setBody(event.target.value);
              setOverride(false);
            }}
          />
        )}
      </Field>
      <Field label="Name shown with the answer (optional)">
        {(id) => (
          <input
            id={id}
            className={inputClass}
            value={name}
            onChange={(event) => setName(event.target.value)}
          />
        )}
      </Field>
      {!lint.clean ? (
        <div role="alert" className="space-y-1 text-sm">
          {lint.hits.map((hit) => (
            <p key={hit.rule} className="text-ds-warning">
              {LINT_COPY[hit.rule]}
            </p>
          ))}
          <label className="flex items-start gap-2">
            <input
              type="checkbox"
              checked={override}
              onChange={(event) => setOverride(event.target.checked)}
            />
            <span>I reviewed this warning and want to post anyway.</span>
          </label>
        </div>
      ) : null}
      <Button
        size="sm"
        variant="primary"
        disabled={body.trim() === "" || (!lint.clean && !override) || answer.disabled}
        onClick={() => void answer.run()}
      >
        {answer.pending ? "Posting…" : "Post answer"}
      </Button>
    </div>
  );
}

export function QuestionList(props: {
  readonly questions: readonly AdminQaQuestion[];
  readonly formatTime: (at: Date | string | null | undefined) => string;
  readonly pending?: boolean;
  readonly onModerate?: (question: AdminQaQuestion, state: "published" | "hidden") => void;
  readonly renderAnswers?: (question: AdminQaQuestion) => React.ReactNode;
}) {
  if (props.questions.length === 0)
    return (
      <Empty
        title="No questions yet"
        description="Customer questions appear here as they arrive."
      />
    );
  return (
    <ul className="min-w-0 space-y-3">
      {props.questions.map((question) => (
        <li
          key={question.id}
          data-question={question.id}
          className="min-w-0 space-y-2 rounded-ds-md border border-ds-line bg-ds-card p-4"
        >
          <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
            <span className="min-w-0 text-sm font-medium [overflow-wrap:anywhere]">
              {question.authorDisplayName ?? "Anonymous"} · {question.productId}
            </span>
            <Badge tone={STATE_TONES[question.state]}>{STATE_LABELS[question.state]}</Badge>
          </div>
          <p className="max-w-[70ch] text-sm whitespace-pre-wrap [overflow-wrap:anywhere]">
            {question.body}
          </p>
          <p className="text-xs text-ds-muted tabular-nums">
            Asked {props.formatTime(question.submittedAt)}
          </p>
          <div className="flex flex-wrap gap-2">
            {question.state !== "published" ? (
              <Button
                size="sm"
                variant="primary"
                disabled={props.pending}
                onClick={() => props.onModerate?.(question, "published")}
              >
                Publish
              </Button>
            ) : null}
            {question.state !== "hidden" ? (
              <Button
                size="sm"
                variant="secondary"
                disabled={props.pending}
                onClick={() => props.onModerate?.(question, "hidden")}
              >
                Hide
              </Button>
            ) : null}
          </div>
          {props.renderAnswers?.(question)}
        </li>
      ))}
    </ul>
  );
}

export function QaPagination(props: {
  readonly offset: number;
  readonly count: number;
  readonly onPrevious: () => void;
  readonly onNext: () => void;
}) {
  const { offset, count } = props;
  if (offset === 0 && count < QA_PAGE_SIZE) return null;
  const hasMore = count >= QA_PAGE_SIZE;
  const capped = hasMore && offset + QA_PAGE_SIZE > QA_MAX_OFFSET;
  return (
    <div className="flex min-w-0 flex-wrap items-center justify-between gap-2 text-sm">
      <span className="tabular-nums text-ds-muted">
        {count === 0 ? "No more questions" : `Showing ${offset + 1} to ${offset + count}`}
      </span>
      <div className="flex gap-2">
        <Button size="sm" variant="secondary" disabled={offset <= 0} onClick={props.onPrevious}>
          Previous
        </Button>
        <Button size="sm" variant="secondary" disabled={!hasMore || capped} onClick={props.onNext}>
          Next
        </Button>
      </div>
      {capped ? (
        <p role="note" className="w-full text-xs text-ds-muted">
          Narrow your filters to browse beyond the first 10,000 results.
        </p>
      ) : null}
    </div>
  );
}

export function AiSummaryCard(props: {
  readonly summary: AdminAiSummary | null;
  readonly pending?: boolean;
  readonly productId: string;
  readonly onProductChange?: (productId: string) => void;
  readonly products?: readonly string[];
  readonly onGenerate?: ((force: boolean) => void) | undefined;
}) {
  const { summary } = props;
  const hasProduct = props.productId.trim() !== "";
  return (
    <SectionCard
      title="Product review summary"
      description="Short summary of positive and critical themes for one product."
    >
      <Field label="Product">
        {(id) => (
          <>
            <input
              id={id}
              list={`${id}-skus`}
              className={inputClass}
              placeholder="sku-pour-over-kettle"
              value={props.productId}
              onChange={(event) => props.onProductChange?.(event.target.value)}
            />
            <datalist id={`${id}-skus`}>
              {(props.products ?? []).map((sku) => (
                <option key={sku} value={sku} />
              ))}
            </datalist>
          </>
        )}
      </Field>
      <p className="text-xs text-ds-muted">{AI_REVIEW_NOTE}</p>
      <div className="flex flex-wrap gap-2">
        <Button
          size="sm"
          variant="primary"
          disabled={!hasProduct || props.pending || !props.onGenerate}
          onClick={() => props.onGenerate?.(summary !== null)}
        >
          {props.pending ? "Working…" : summary ? "Regenerate" : "Generate summary"}
        </Button>
      </div>
      {summary ? (
        <div data-ai-summary="" className="min-w-0 space-y-3">
          <p className="max-w-[70ch] text-sm [overflow-wrap:anywhere]">{summary.summaryText}</p>
          <div className="grid min-w-0 gap-3 sm:grid-cols-2">
            <ThemePills title="Positive themes" tone="ok" themes={summary.positiveThemes} />
            <ThemePills title="Critical themes" tone="warn" themes={summary.criticalThemes} />
          </div>
          <p className="text-xs text-ds-muted tabular-nums">
            Based on {summary.sourceReviewCount} reviews, rated {summary.minRatingSeen} to{" "}
            {summary.maxRatingSeen} stars.
          </p>
        </div>
      ) : null}
    </SectionCard>
  );
}

function ThemePills(props: {
  readonly title: string;
  readonly tone: "ok" | "warn";
  readonly themes: readonly string[];
}) {
  return (
    <div className="min-w-0 space-y-1">
      <p className="text-xs font-medium text-ds-muted">{props.title}</p>
      {props.themes.length === 0 ? (
        <p className="text-xs text-ds-dim">None found</p>
      ) : (
        <div className="flex min-w-0 flex-wrap gap-1.5">
          {props.themes.map((theme) => (
            <Badge key={theme} tone={props.tone}>
              {theme}
            </Badge>
          ))}
        </div>
      )}
    </div>
  );
}

export function QaTab() {
  const { client } = useStudio();
  const formatTime = useStoreTime();
  const [filter, setFilter] = useState<QaFilter>("all");
  const [productSearch, setProductSearch] = useState("");
  const [offset, setOffset] = useState(0);
  const [summaryProduct, setSummaryProduct] = useState("");
  const [summary, setSummary] = useState<AdminAiSummary | null>(null);
  const questions = useResource(qaQueueKey(filter, productSearch, offset), () =>
    client.listQaQueue({
      state: filter,
      ...(productSearch.trim() === "" ? {} : { productId: productSearch.trim() }),
      limit: QA_PAGE_SIZE,
      offset,
    }),
  );
  const moderate = useAction(
    (question: AdminQaQuestion, state: "published" | "hidden") =>
      client.moderateQuestion(question.id, state),
    {
      success: (result) =>
        result.state === "published" ? "Question published" : "Question hidden",
    },
  );
  const generate = useAction(
    (force: boolean) =>
      client.generateAiSummary(summaryProduct.trim(), force ? { force: true } : undefined),
    { success: "Summary ready. Review it before use.", onSuccess: setSummary },
  );
  const products =
    questions.status === "ready"
      ? [...new Set(questions.data.map((question) => question.productId))]
      : [];

  return (
    <>
      <SectionCard
        title="Customer questions"
        description="Approve questions before they appear on product pages, then post store replies."
      >
        <div className="flex min-w-0 flex-wrap items-end gap-3">
          <div className="flex flex-wrap gap-2" role="group" aria-label="Question state">
            {QA_FILTERS.map((option) => (
              <Button
                key={option.id}
                size="sm"
                variant={filter === option.id ? "primary" : "secondary"}
                aria-pressed={filter === option.id}
                onClick={() => {
                  setFilter(option.id);
                  setOffset(0);
                }}
              >
                {option.label}
              </Button>
            ))}
          </div>
          <div className="min-w-0 flex-1 sm:max-w-xs">
            <Field label="Product (SKU)">
              {(id) => (
                <input
                  id={id}
                  className={inputClass}
                  placeholder="All products"
                  value={productSearch}
                  onChange={(event) => {
                    setProductSearch(event.target.value);
                    setOffset(0);
                  }}
                />
              )}
            </Field>
          </div>
        </div>
        <ResourceView resource={questions} label="questions">
          {(rows) => (
            <div className="min-w-0 space-y-3">
              <QuestionList
                questions={rows}
                formatTime={formatTime}
                pending={moderate.disabled}
                onModerate={(question, state) => void moderate.run(question, state)}
                renderAnswers={(question) => (
                  <>
                    <AnswerList question={question} />
                    {question.state === "published" ? (
                      <MerchantAnswerComposer question={question} />
                    ) : null}
                  </>
                )}
              />
              <QaPagination
                offset={offset}
                count={rows.length}
                onPrevious={() => setOffset((current) => Math.max(0, current - QA_PAGE_SIZE))}
                onNext={() =>
                  setOffset((current) =>
                    current + QA_PAGE_SIZE > QA_MAX_OFFSET ? current : current + QA_PAGE_SIZE,
                  )
                }
              />
            </div>
          )}
        </ResourceView>
        {questions.status === "error" ? (
          <OffsetRecovery
            offset={offset}
            onPrevious={() => setOffset((current) => Math.max(0, current - QA_PAGE_SIZE))}
            onFirstPage={() => setOffset(0)}
          />
        ) : null}
      </SectionCard>
      <AiSummaryCard
        summary={summary !== null && summary.productId === summaryProduct.trim() ? summary : null}
        pending={generate.pending}
        productId={summaryProduct}
        onProductChange={setSummaryProduct}
        products={products}
        onGenerate={generate.blocked ? undefined : (force) => void generate.run(force)}
      />
    </>
  );
}
