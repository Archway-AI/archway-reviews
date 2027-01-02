import { Badge, Button } from "@archwayai/ui";
import { useState } from "react";
import { lintMerchantReply } from "../../../../../../src/domain/reply-lint.ts";
import type { AdminQaListedAnswer, AdminQaQuestion } from "../../../client.ts";
import { useAction, useStudio } from "../../runtime.tsx";
import { Field, inputClass, useStoreTime } from "../../ui.tsx";
import { contentErrorCopy, LINT_COPY } from "./content-errors.ts";

const AUTHOR_LABELS: Readonly<Record<AdminQaListedAnswer["authorKind"], string>> = {
  merchant: "Merchant",
  verified_buyer: "Verified buyer",
  community: "Shopper",
};

const ANSWER_STATES: Readonly<
  Record<
    AdminQaListedAnswer["state"],
    { readonly label: string; readonly tone: "ok" | "idle" | "warn" }
  >
> = {
  published: { label: "Published", tone: "ok" },
  hidden: { label: "Hidden", tone: "idle" },
  erased: { label: "Erased", tone: "warn" },
};

function ErrorLines(props: { readonly error: unknown }) {
  const lines = contentErrorCopy(props.error);
  if (!lines) return null;
  return (
    <div role="alert" data-answer-error="" className="min-w-0 space-y-1 text-sm">
      {lines.map((line) => (
        <p key={line} className="text-ds-danger">
          {line}
        </p>
      ))}
    </div>
  );
}

function AnswerEditor(props: {
  readonly answer: AdminQaListedAnswer;
  readonly onClose: () => void;
}) {
  const { client } = useStudio();
  const [body, setBody] = useState(props.answer.body);
  const lint = lintMerchantReply(body);
  const save = useAction(() => client.updateQaAnswer(props.answer.id, { body: body.trim() }), {
    success: "Answer updated",
    onSuccess: props.onClose,
  });
  const changed = body.trim() !== "" && body.trim() !== props.answer.body.trim();
  return (
    <div className="min-w-0 space-y-2" data-answer-editor="">
      <Field label="Edit answer">
        {(id) => (
          <textarea
            id={id}
            rows={3}
            className={inputClass}
            value={body}
            readOnly={save.pending}
            onChange={(event) => setBody(event.target.value)}
          />
        )}
      </Field>
      {lint.hits.map((hit) => (
        <p key={hit.rule} className="text-sm text-ds-warning">
          {LINT_COPY[hit.rule]}
        </p>
      ))}
      <ErrorLines error={save.error} />
      <div className="flex flex-wrap gap-2">
        <Button
          size="sm"
          variant="primary"
          disabled={!changed || !lint.clean || save.disabled}
          onClick={() => void save.run()}
        >
          {save.pending ? "Saving…" : "Save"}
        </Button>
        <Button size="sm" variant="ghost" disabled={save.pending} onClick={props.onClose}>
          Cancel
        </Button>
      </div>
    </div>
  );
}

function AnswerRow(props: {
  readonly answer: AdminQaListedAnswer;
  readonly questionPublished: boolean;
}) {
  const { answer } = props;
  const { client } = useStudio();
  const formatTime = useStoreTime();
  const [editing, setEditing] = useState(false);
  const toggle = useAction(
    (state: "published" | "hidden") => client.updateQaAnswer(answer.id, { state }),
    { success: (result) => (result.state === "hidden" ? "Answer hidden" : "Answer published") },
  );
  const state = ANSWER_STATES[answer.state];
  return (
    <li
      data-answer={answer.id}
      className="min-w-0 space-y-2 rounded-ds-sm bg-ds-subtle p-3 text-sm"
    >
      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
        <Badge tone={answer.authorKind === "merchant" ? "accent" : "neutral"}>
          {AUTHOR_LABELS[answer.authorKind]}
        </Badge>
        <Badge tone={state.tone}>{state.label}</Badge>
        <span className="min-w-0 text-xs text-ds-muted [overflow-wrap:anywhere]">
          {answer.authorDisplayName ?? "Anonymous"} · {formatTime(answer.createdAt)}
        </span>
      </div>
      {editing ? (
        <AnswerEditor answer={answer} onClose={() => setEditing(false)} />
      ) : (
        <p className="whitespace-pre-wrap [overflow-wrap:anywhere]">{answer.body}</p>
      )}
      {answer.state !== "erased" && !editing ? (
        <div className="flex flex-wrap gap-2">
          {answer.state === "hidden" && !props.questionPublished ? (
            <p className="text-xs text-ds-muted">
              Publish the question before publishing this answer.
            </p>
          ) : (
            <Button
              size="sm"
              variant="secondary"
              disabled={toggle.disabled}
              onClick={() => void toggle.run(answer.state === "published" ? "hidden" : "published")}
            >
              {answer.state === "published" ? "Hide" : "Publish"}
            </Button>
          )}
          {answer.authorKind === "merchant" ? (
            <Button size="sm" variant="ghost" onClick={() => setEditing(true)}>
              Edit
            </Button>
          ) : null}
        </div>
      ) : null}
      <ErrorLines error={toggle.error} />
    </li>
  );
}

/** The question's answers as the list returned them, with how many more it has. */
export function AnswerList(props: { readonly question: AdminQaQuestion }) {
  const answers = props.question.answers ?? [];
  if (answers.length === 0) return null;
  const total = props.question.answerCount ?? answers.length;
  return (
    <div className="min-w-0 space-y-2" data-answers="">
      {total > answers.length ? (
        <p className="text-xs text-ds-muted tabular-nums">
          {answers.length} of {total} answers shown
        </p>
      ) : null}
      <ul className="min-w-0 space-y-2">
        {answers.map((answer) => (
          <AnswerRow
            key={answer.id}
            answer={answer}
            questionPublished={props.question.state === "published"}
          />
        ))}
      </ul>
    </div>
  );
}
