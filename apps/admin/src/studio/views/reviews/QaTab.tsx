import { ProductPicker } from "./ProductPicker.tsx";
import { TriangleAlert } from "lucide-react";
import { Checkbox, EmptyState } from "@archwayai/ui";
import { catalogName, useCatalogProducts } from "../catalog/products.ts";
import { initialsOf } from "../../session.ts";
import { productLabel } from "./product.ts";
import { Badge, Button, FilterChips, ListControls, SelectField } from "@archwayai/ui";
import { useEffect, useRef, useState } from "react";
import { lintMerchantReply } from "../../../../../../src/domain/reply-lint.ts";
import type { AdminAiSummary, AdminQaQuestion } from "../../../client.ts";
import { describeError, useAction, useResource, useStudio } from "../../runtime.tsx";
import { Empty, Field, inputClass, ResourceView, SectionCard, useStoreTime } from "../../ui.tsx";
import { LINT_COPY } from "./content-errors.ts";
import { OffsetRecovery } from "./OffsetRecovery.tsx";
import { AnswerList } from "./QaAnswers.tsx";

export type QaFilter = AdminQaQuestion["state"] | "all";

export const QA_FILTERS: readonly { readonly id: QaFilter; readonly label: string }[] = [
  { id: "pending", label: "Waiting" },
  { id: "published", label: "Published" },
  { id: "hidden", label: "Hidden" },
  { id: "all", label: "All" },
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

const EMPTY_FILTER = {
  pending: "Nothing waiting for a decision",
  published: "No published questions",
  hidden: "No hidden questions",
} as const;

const STATE_TONES = { pending: "warn", published: "ok", hidden: "idle" } as const;
const STATE_LABELS = { pending: "Waiting", published: "Published", hidden: "Hidden" } as const;

export const AI_REVIEW_NOTE =
  "Uses at least three published reviews. A new summary replaces the one shoppers can see.";

function MerchantAnswerComposer(props: {
  readonly question: AdminQaQuestion;
  readonly hide: React.ReactNode;
}) {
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
    <div className="max-w-[70ch] min-w-0 space-y-2 border-t border-ds-line pt-3">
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
            <Checkbox
              checked={override}
              onCheckedChange={(checked) => setOverride(checked === true)}
            />
            <span>I reviewed this warning and want to post anyway.</span>
          </label>
        </div>
      ) : null}
      <div className="flex flex-wrap gap-2">
        <Button
          size="sm"
          variant="primary"
          disabled={body.trim() === "" || (!lint.clean && !override) || answer.disabled}
          onClick={() => void answer.run()}
        >
          {answer.pending ? "Posting…" : "Post answer"}
        </Button>
        {props.hide}
      </div>
    </div>
  );
}

export function QuestionList(props: {
  readonly questions: readonly AdminQaQuestion[];
  readonly formatTime: (at: Date | string | null | undefined) => string;
  readonly pending?: boolean;
  readonly onModerate?: (question: AdminQaQuestion, state: "published" | "hidden") => void;
  readonly renderAnswers?: (question: AdminQaQuestion, hide: React.ReactNode) => React.ReactNode;
}) {
  if (props.questions.length === 0)
    return (
      <Empty
        title="No questions yet"
        description="Customer questions appear here as they arrive."
      />
    );
  const hide = (question: AdminQaQuestion) =>
    question.state !== "hidden" ? (
      <Button
        size="sm"
        variant="ghost"
        disabled={props.pending}
        onClick={() => props.onModerate?.(question, "hidden")}
      >
        Hide
      </Button>
    ) : null;
  return (
    <ul className="min-w-0 space-y-3">
      {props.questions.map((question, index) => (
        <li
          key={question.id}
          id={"question-" + question.id}
          tabIndex={-1}
          data-question={question.id}
          className="min-w-0 space-y-2 rounded-ds-md border border-ds-line bg-ds-card p-4"
        >
          <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-2 text-sm font-medium">
              <span
                aria-hidden="true"
                className="grid size-8 shrink-0 place-items-center rounded-full bg-ds-subtle text-xs"
              >
                {initialsOf(question.authorDisplayName ?? "Anonymous")}
              </span>
              <span>
                {question.authorDisplayName ?? "Anonymous"}
                <span className="block text-xs font-normal text-ds-muted">
                  {productLabel(question.productId, question.productName)}, asked{" "}
                  {props.formatTime(question.submittedAt)}
                </span>
              </span>
            </div>
            <Badge tone={STATE_TONES[question.state]}>{STATE_LABELS[question.state]}</Badge>
          </div>
          <p className="max-w-[70ch] text-sm whitespace-pre-wrap [overflow-wrap:anywhere]">
            {question.body}
          </p>
          {props.renderAnswers?.(question, hide(question))}
          <div className="flex flex-wrap gap-2">
            {question.state !== "published" ? (
              <p className="w-full text-[13px] leading-[18px] text-ds-dim">
                Publish this question before writing an answer.
              </p>
            ) : null}
            {question.state !== "published" ? (
              <Button
                size="sm"
                variant={index === 0 && question.state === "pending" ? "primary" : "secondary"}
                disabled={props.pending}
                onClick={() => props.onModerate?.(question, "published")}
              >
                Publish question
              </Button>
            ) : null}
            {question.state !== "published" || !props.renderAnswers ? hide(question) : null}
          </div>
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
  readonly error?: unknown;
  readonly summary: AdminAiSummary | null;
  readonly pending?: boolean;
  readonly productId: string;
  readonly onProductChange?: (productId: string) => void;
  readonly products?: readonly { value: string; label: string }[];
  readonly onGenerate?: ((force: boolean) => void) | undefined;
}) {
  const { summary } = props;
  const [manual, setManual] = useState(false);
  const [chosenName, setChosenName] = useState<string | null>(null);
  const hasProduct = props.productId.trim() !== "";
  return (
    <SectionCard title="What reviews say">
      <Field label="Product">
        {(id) => (
          <SelectField
            id={id}
            placeholder="Choose a product"
            value={manual ? "other" : props.productId ? "product:" + props.productId : ""}
            options={[
              ...(props.products ?? []).map((p) => ({ ...p, value: "product:" + p.value })),
              { value: "other", label: "Other product…" },
            ]}
            onValueChange={(v) => {
              setManual(v === "other");
              props.onProductChange?.(v === "other" ? "" : v.slice("product:".length));
            }}
          />
        )}
      </Field>
      {manual ? (
        <>
          <Field label="Find a product">
            {(id) => (
              <ProductPicker
                id={id}
                placeholder="Find a product"
                value={hasProduct ? { id: props.productId, name: chosenName } : null}
                pageReviews={(props.products ?? []).map((p) => ({
                  productId: p.value,
                  productName: p.label,
                }))}
                onChange={(product) => {
                  setChosenName(product?.name ?? null);
                  props.onProductChange?.(product?.id ?? "");
                }}
              />
            )}
          </Field>
          <details>
            <summary className="cursor-pointer text-sm">For developers</summary>
            <Field label="Product ID">
              {(id) => (
                <input
                  id={id}
                  className={inputClass}
                  value={props.productId}
                  onChange={(e) => {
                    setChosenName(null);
                    props.onProductChange?.(e.target.value);
                  }}
                />
              )}
            </Field>
          </details>
        </>
      ) : null}
      {summary ? (
        <div data-ai-summary="" className="space-y-3 text-sm">
          {[
            { title: "Good", themes: summary.positiveThemes },
            { title: "Not so good", themes: summary.criticalThemes },
          ].map(({ title, themes }) => (
            <div key={title}>
              <p className="font-medium">{title}</p>
              <p>{themes.length ? themes.join(". ") : "None found"}</p>
            </div>
          ))}
          <p className="text-[13px] leading-[18px] text-ds-dim">
            From {summary.sourceReviewCount} published reviews. Read it before you use it.
          </p>
          <p className="text-xs text-ds-muted">A new summary replaces the one shoppers can see.</p>
        </div>
      ) : (
        <p className="text-xs text-ds-muted">{AI_REVIEW_NOTE}</p>
      )}
      {props.error ? (
        <p role="alert" className="rounded-ds-md border border-ds-line bg-ds-subtle p-3 text-sm">
          <TriangleAlert aria-hidden className="inline size-4 text-ds-warning" />{" "}
          <strong>{describeError(props.error).title}</strong>{" "}
          {describeError(props.error).title === "Too few published reviews to summarize"
            ? "Choose another product. "
            : null}
          {describeError(props.error).description}
        </p>
      ) : null}
      <div className="flex flex-wrap gap-2">
        <Button
          size="sm"
          variant="secondary"
          disabled={!hasProduct || props.pending || !props.onGenerate}
          onClick={() => props.onGenerate?.(summary !== null)}
        >
          {props.pending ? "Working…" : summary ? "Write it again" : "Generate summary"}
        </Button>
      </div>
    </SectionCard>
  );
}

export function QaTab() {
  const { client } = useStudio();
  const formatTime = useStoreTime();
  const {
    location: { target },
  } = useStudio();
  const { setup } = useStudio();
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<QaFilter>(target?.kind === "question" ? "all" : "pending");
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
  const [missing, setMissing] = useState(false);
  const pendingQuestion = useRef<string | null>(null);
  useEffect(() => {
    setMissing(false);
    if (target?.kind !== "question") return;
    pendingQuestion.current = target.id;
    setFilter("all");
    setProductSearch("");
    setOffset(0);
    setQuery("");
  }, [target]);
  const loaded = questions.status === "ready" ? questions.data : null;
  useEffect(() => {
    if (
      pendingQuestion.current &&
      loaded &&
      filter === "all" &&
      !productSearch &&
      !query &&
      offset === 0
    ) {
      const node = document.getElementById("question-" + pendingQuestion.current);
      pendingQuestion.current = null;
      setMissing(!node);
      node?.focus();
    }
  }, [target, loaded, filter, productSearch, query, offset]);
  const moderate = useAction(
    (question: AdminQaQuestion, state: "published" | "hidden") =>
      client.moderateQuestion(question.id, state),
    {
      onSuccess: (result) => {
        if (result.state === "published" && filter !== "all") {
          pendingQuestion.current = result.id;
          setFilter("all");
          setOffset(0);
          setProductSearch("");
          setQuery("");
        }
      },
      success: (result) =>
        result.state === "published" ? "Question published" : "Question hidden",
    },
  );
  const [attemptedProduct, setAttemptedProduct] = useState("");
  const generate = useAction(
    (force: boolean) =>
      client.generateAiSummary(summaryProduct.trim(), force ? { force: true } : undefined),
    { success: "Summary ready.", onSuccess: setSummary, errorShownInline: () => true },
  );
  const catalog = useCatalogProducts();
  const named = (q: AdminQaQuestion) => ({
    ...q,
    productName: q.productName ?? catalogName(catalog, q.productId) ?? null,
  });
  const matches = (q: AdminQaQuestion) =>
    [q.body, q.authorDisplayName, productLabel(q.productId, q.productName)].some((v) =>
      v?.toLowerCase().includes(query.trim().toLowerCase()),
    );
  const products =
    questions.status === "ready"
      ? [
          ...new Map(
            questions.data
              .map(named)
              .map((q) => [
                q.productId,
                { value: q.productId, label: productLabel(q.productId, q.productName) },
              ]),
          ).values(),
        ]
      : [];

  return (
    <>
      <ListControls
        label="Search questions on this page"
        query={query}
        placeholder="Search questions"
        onSearch={setQuery}
        filters={
          <Field label="Product ID">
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
        }
      >
        <FilterChips
          label="Question state"
          options={QA_FILTERS.map(({ id, label }) => {
            const counts = setup.status === "ready" ? setup.data.counts : null;
            const count =
              id === "pending"
                ? counts?.pendingQuestions
                : id === "hidden"
                  ? counts?.hiddenQuestions
                  : id === "published"
                    ? counts?.publishedQuestions
                    : counts?.hiddenQuestions != null && counts.publishedQuestions != null
                      ? counts.pendingQuestions + counts.hiddenQuestions + counts.publishedQuestions
                      : null;
            return { value: id, label: count == null ? label : label + " " + count };
          })}
          value={filter}
          onValueChange={(v) => {
            setFilter(v);
            setOffset(0);
          }}
        />
      </ListControls>
      {missing ? (
        <p role="status" className="rounded-ds-md border border-ds-line p-3 text-sm">
          <TriangleAlert aria-hidden className="inline size-4 text-ds-danger" />{" "}
          <strong className="font-medium">This question is no longer in the results.</strong>{" "}
          <span className="text-[13px] leading-[18px] text-ds-muted">
            Try another search or refresh the list.
          </span>
        </p>
      ) : null}
      <div className="grid items-start gap-5 lg:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
        <div className={questions.status === "error" ? "min-w-0 lg:col-span-2" : "min-w-0"}>
          <ResourceView
            resource={questions}
            label="questions"
            failureTitle="Questions did not load."
          >
            {(rows) => (
              <div className="min-w-0 space-y-3">
                {!rows.length &&
                (filter !== "all" || productSearch.trim() || query || offset > 0) ? (
                  <EmptyState
                    title={
                      filter !== "all" && !productSearch.trim() && !query && !offset
                        ? EMPTY_FILTER[filter]
                        : "No matches on this page"
                    }
                    secondaryLabel="See all questions"
                    onSecondary={() => {
                      setQuery("");
                      setProductSearch("");
                      setFilter("all");
                      setOffset(0);
                    }}
                  />
                ) : query && !rows.map(named).some(matches) ? (
                  <Empty
                    title="No matches on this page"
                    description="Try a different search or another page."
                  />
                ) : (
                  <QuestionList
                    questions={rows.map(named).filter(matches)}
                    formatTime={formatTime}
                    pending={moderate.disabled}
                    onModerate={(question, state) => void moderate.run(question, state)}
                    renderAnswers={(question, hide) => (
                      <>
                        <AnswerList question={question} />
                        {question.state === "published" ? (
                          <MerchantAnswerComposer question={question} hide={hide} />
                        ) : null}
                      </>
                    )}
                  />
                )}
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
        </div>
        {questions.status === "error" ? (
          <SectionCard title="Waiting and published questions">
            <p className="text-sm text-ds-muted">Questions unavailable</p>
          </SectionCard>
        ) : null}
        <AiSummaryCard
          error={attemptedProduct === summaryProduct.trim() ? generate.error : null}
          summary={summary !== null && summary.productId === summaryProduct.trim() ? summary : null}
          pending={generate.pending}
          productId={summaryProduct}
          onProductChange={setSummaryProduct}
          products={products}
          onGenerate={
            generate.blocked
              ? undefined
              : (force) => {
                  setAttemptedProduct(summaryProduct.trim());
                  void generate.run(force);
                }
          }
        />
      </div>
    </>
  );
}
