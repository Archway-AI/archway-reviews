import { ReviewSection } from "./ReviewSection.tsx";
import { Button } from "@archwayai/ui";
import { useEffect, useRef, useState } from "react";
import {
  validTag,
  type FollowUp,
  type FollowUpEdit,
} from "../../../../../../src/domain/review-follow-up.ts";
import { ReviewsAdminApiError, type ReviewsAdminClient } from "../../../client.ts";
import { canMutate, useStudio, useTenant } from "../../runtime.tsx";
import { Field, inputClass, useStoreTime } from "../../ui.tsx";

interface Draft {
  client: ReviewsAdminClient;
  saved: FollowUp;
  tags: string;
  note: string;
  assignment: FollowUpEdit["assignment"] | "handoff";
  escalated: boolean;
}

interface FollowUpPanelProps {
  reviewId: string;
  disabled?: boolean;
  reloadList: () => void;
}

export function FollowUpPanel(props: FollowUpPanelProps) {
  const tenant = useTenant();
  if (!canMutate(tenant)) return null;
  return (
    <VerifiedFollowUp key={tenant.state === "verified" ? tenant.tenantId : "sample"} {...props} />
  );
}
function VerifiedFollowUp({ reviewId, disabled = false, reloadList }: FollowUpPanelProps) {
  const { client, notify } = useStudio();
  const formatTime = useStoreTime();
  const [draft, setDraft] = useState<Draft>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const locked = busy || disabled;
  const epoch = useRef(0);
  useEffect(() => {
    setDraft(undefined);
    setError("");
    setBusy(false);
    return () => {
      epoch.current++;
    };
  }, [client, reviewId]);
  const current = draft?.client === client && draft.saved.reviewId === reviewId ? draft : undefined;
  const handoff = current?.assignment === "handoff";
  const tags =
    current?.tags
      .split(",")
      .map((t) => t.trim().normalize("NFC").toLowerCase())
      .filter(Boolean) ?? [];
  const invalid = tags.length > 12 || !tags.every(validTag) || new Set(tags).size !== tags.length;
  async function request(edit?: FollowUpEdit) {
    if (locked) return;
    const token = ++epoch.current;
    setError("");
    setBusy(true);
    try {
      const saved = edit
        ? await client.saveReviewFollowUp(reviewId, edit)
        : await client.getReviewFollowUp(reviewId);
      if (
        handoff &&
        edit &&
        (saved.owner !== null || !saved.escalated || saved.version !== edit.version + 1)
      ) {
        throw new Error("Unconfirmed handoff");
      }
      // The tenant-scoped list can outlive this drawer. Refresh it on a save
      // or a successful reload of an existing draft, never on an initial read.
      if (edit || current) reloadList();
      if (epoch.current !== token) return;
      setDraft({
        client,
        saved,
        tags: saved.tags.join(", "),
        note: saved.note,
        assignment: "keep",
        escalated: saved.escalated,
      });
      if (edit) notify({ tone: "ok", title: "Team follow-up saved" });
    } catch (e) {
      if (epoch.current !== token) return;
      const status = e instanceof ReviewsAdminApiError ? e.status : null;
      if (status === 403 || status === 404) setDraft(undefined);
      setError(
        status === 409
          ? "Someone else changed this review. Reload before saving."
          : status === 403 || status === 404
            ? "Team follow-up is unavailable."
            : edit
              ? "Could not confirm your changes. Reload to check the saved version."
              : "Unable to load team follow-up.",
      );
    } finally {
      if (epoch.current === token) setBusy(false);
    }
  }
  return (
    <ReviewSection
      title="Team follow-up"
      description="Only this store’s review team can see these details. Nothing here is sent to the shopper."
    >
      {error && (
        <p role="alert" className="mb-2 text-sm text-ds-danger">
          {error}
        </p>
      )}
      {!current ? (
        <Button variant="secondary" size="sm" disabled={locked} onClick={() => void request()}>
          {busy ? "Loading…" : "Open team follow-up"}
        </Button>
      ) : (
        <fieldset className="min-w-0 space-y-3 text-sm">
          <div className="flex flex-wrap items-center gap-2">
            <span role="status" className="mr-auto min-w-0 [overflow-wrap:anywhere]">
              {handoff
                ? "Saving will release the claim and add this review to Unassigned escalations."
                : current.assignment === "claim"
                  ? "Assigning to you"
                  : current.assignment === "release"
                    ? "Releasing claim"
                    : current.saved.mine
                      ? "Assigned to you"
                      : current.saved.owner
                        ? "Assigned to " + current.saved.owner
                        : "Unassigned"}
            </span>
            {!handoff && (!current.saved.owner || current.saved.canRelease) && (
              <Button
                type="button"
                variant="secondary"
                size="sm"
                disabled={locked}
                onClick={() =>
                  setDraft({
                    ...current,
                    assignment:
                      current.assignment !== "keep"
                        ? "keep"
                        : current.saved.owner
                          ? "release"
                          : "claim",
                  })
                }
              >
                {current.assignment !== "keep"
                  ? "Undo assignment change"
                  : current.saved.owner
                    ? "Release claim"
                    : "Assign to me"}
              </Button>
            )}
            {current.saved.owner &&
              current.saved.canRelease &&
              (current.assignment === "keep" || handoff) && (
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  disabled={locked}
                  onClick={() => setDraft({ ...current, assignment: handoff ? "keep" : "handoff" })}
                >
                  {handoff ? "Undo assignment change" : "Hand off to team"}
                </Button>
              )}
          </div>
          <Field
            label="Tags"
            hint="Separate up to 12 tags with commas. Use a hyphen for spaces."
            error={
              invalid ? "Use unique tags up to 32 characters. Start each with a letter." : null
            }
          >
            {(id) => (
              <input
                id={id}
                value={current.tags}
                disabled={locked}
                maxLength={410}
                className={inputClass}
                placeholder="fit, packaging"
                autoComplete="off"
                onChange={(e) => setDraft({ ...current, tags: e.target.value })}
              />
            )}
          </Field>
          <Field
            label="Private team note"
            hint="Leave out personal information. Saving replaces the previous note."
          >
            {(id) => (
              <textarea
                id={id}
                className={inputClass + " min-h-24"}
                value={current.note}
                disabled={locked}
                maxLength={2000}
                rows={3}
                onChange={(e) => setDraft({ ...current, note: e.target.value })}
              />
            )}
          </Field>
          <label className="flex items-center gap-2">
            <input
              type="checkbox"
              disabled={handoff || locked}
              checked={handoff || current.escalated}
              onChange={(e) => setDraft({ ...current, escalated: e.target.checked })}
            />{" "}
            Escalate for team review
          </label>
          <div className="flex flex-wrap items-center gap-2">
            {/* Keep focus while the request guard blocks repeat saves. */}
            <Button
              size="sm"
              type="button"
              disabled={invalid || !!error}
              aria-disabled={locked || undefined}
              className="aria-disabled:pointer-events-none aria-disabled:opacity-50"
              onClick={() =>
                void request({
                  version: current.saved.version,
                  assignment: current.assignment === "handoff" ? "release" : current.assignment,
                  tags,
                  escalated: handoff || current.escalated,
                  note: current.note,
                })
              }
            >
              {busy ? "Working…" : "Save follow-up"}
            </Button>
            {error && (
              <Button
                size="sm"
                type="button"
                variant="secondary"
                disabled={locked}
                onClick={() => void request()}
              >
                Discard draft and reload
              </Button>
            )}
          </div>
          {current.saved.history.length > 0 && (
            <details>
              <summary className="cursor-pointer">Recent team activity</summary>
              <ul className="mt-2 space-y-2 text-xs text-ds-muted">
                {current.saved.history.map((h, i) => (
                  <li key={current.saved.version - i}>
                    {h.changes.join(" · ")} · {h.by} · {formatTime(new Date(h.whenMs))}
                  </li>
                ))}
              </ul>
            </details>
          )}
        </fieldset>
      )}
    </ReviewSection>
  );
}
