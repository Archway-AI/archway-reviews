import { Button } from "@archwayai/ui";
import { useEffect, useRef, useState } from "react";
import {
  TEMPLATE_LIMIT,
  validTemplateSet,
  type ReplyTemplate,
  type ReplyTemplates,
} from "../../../../../../src/domain/reply-templates.ts";
import { ReviewsAdminApiError, type ReviewsAdminClient } from "../../../client.ts";
import { canMutate, useTenant, useStudio } from "../../runtime.tsx";
import { Field, inputClass } from "../../ui.tsx";

type Props = { disabled: boolean; hasBody: boolean; insert: (t: ReplyTemplate) => void };
export function TeamReplies(props: Props) {
  const tenant = useTenant();
  const { client } = useStudio();
  if (!canMutate(tenant) || typeof client.getReplyTemplates !== "function") return null;
  return (
    <Library
      key={tenant.state === "verified" ? tenant.tenantId : "sample"}
      {...props}
      client={client}
    />
  );
}
const blank: ReplyTemplate = { name: "", body: "", channel: "public" };
function Library({ client, disabled, hasBody, insert }: Props & { client: ReviewsAdminClient }) {
  const [loaded, setLoaded] = useState<{ client: ReviewsAdminClient; set: ReplyTemplates }>();
  const [edit, setEdit] = useState<{ index: number; value: ReplyTemplate }>();
  const [remove, setRemove] = useState<number>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const epoch = useRef(0);
  useEffect(() => {
    setEdit(undefined);
    setLoaded(undefined);
    setBusy(false);
    setError("");
    setRemove(undefined);
    return () => {
      epoch.current++;
    };
  }, [client]);
  const library = loaded?.client === client ? loaded.set : undefined;
  async function request(templates?: ReplyTemplate[]) {
    if (busy || disabled || (templates && !library?.canManage)) return;
    const token = ++epoch.current;
    setBusy(true);
    setError("");
    try {
      const set =
        templates && library
          ? await client.setReplyTemplates({ version: library.version, templates })
          : await client.getReplyTemplates();
      if (token !== epoch.current) return;
      setLoaded({ client, set });
      setEdit(undefined);
      setRemove(undefined);
    } catch (e) {
      if (token !== epoch.current) return;
      const status = e instanceof ReviewsAdminApiError ? e.status : 0;
      if (status === 403) {
        setLoaded(undefined);
        setEdit(undefined);
        setRemove(undefined);
      }
      setError(
        status === 409
          ? "Another lead changed these templates. Reload before saving."
          : "Could not confirm the saved templates. Reload to check.",
      );
    } finally {
      if (token === epoch.current) setBusy(false);
    }
  }
  const templates = library?.templates ?? [];
  const next = templates.slice();
  if (edit)
    next[edit.index] = {
      ...edit.value,
      name: edit.value.name.trim(),
      body: edit.value.body.trim(),
    };
  const valid = validTemplateSet({ version: 0, templates: next });
  return (
    <fieldset className="min-w-0 space-y-2 text-sm" disabled={disabled || busy}>
      {!library ? (
        <Button
          size="sm"
          variant="secondary"
          disabled={disabled || busy}
          onClick={() => void request()}
        >
          Open reply templates
        </Button>
      ) : (
        <>
          <p className="font-medium">Team reply templates</p>
          {hasBody ? (
            <p>Clear your draft before inserting a template.</p>
          ) : (
            <p>Choose a draft, then review the text and destination before sending.</p>
          )}
          {!templates.length && <p>No templates saved for this store.</p>}
          {templates.map((t, i) => (
            <div key={t.name} className="space-y-1 rounded-ds-md border border-ds-line p-2">
              <p className="break-words font-medium">
                {t.name} · {t.channel === "private" ? "Private email" : "Public on site"}
              </p>
              <p className="whitespace-pre-wrap break-words">{t.body}</p>
              <div className="flex flex-wrap gap-2">
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={
                    disabled || busy || hasBody || !!edit || remove !== undefined || !!error
                  }
                  onClick={() => insert(t)}
                >
                  Use draft
                </Button>
                {library.canManage && !edit && remove === undefined && (
                  <>
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => setEdit({ index: i, value: t })}
                    >
                      Edit template
                    </Button>
                    <Button size="sm" variant="ghost" onClick={() => setRemove(i)}>
                      Remove template
                    </Button>
                  </>
                )}
                {remove === i && library.canManage && (
                  <>
                    <Button
                      size="sm"
                      variant="danger"
                      onClick={() => void request(templates.filter((_, j) => j !== i))}
                    >
                      Remove for everyone
                    </Button>
                    <Button size="sm" variant="ghost" onClick={() => setRemove(undefined)}>
                      Cancel removal
                    </Button>
                  </>
                )}
              </div>
            </div>
          ))}
          {library.canManage &&
            remove === undefined &&
            !edit &&
            templates.length < TEMPLATE_LIMIT && (
              <Button
                size="sm"
                variant="secondary"
                onClick={() => setEdit({ index: templates.length, value: blank })}
              >
                New template
              </Button>
            )}
          {library.canManage && edit && (
            <div className="space-y-2">
              <p>
                Shared with this store’s review team. Leave out buyer details, addresses and
                placeholders.
              </p>
              <Field label="Template name">
                {(id) => (
                  <input
                    className={inputClass}
                    id={id}
                    maxLength={48}
                    value={edit.value.name}
                    onChange={(e) =>
                      setEdit({ ...edit, value: { ...edit.value, name: e.target.value } })
                    }
                  />
                )}
              </Field>
              <Field label="Template text">
                {(id) => (
                  <textarea
                    className={inputClass}
                    id={id}
                    rows={3}
                    maxLength={1000}
                    value={edit.value.body}
                    onChange={(e) =>
                      setEdit({ ...edit, value: { ...edit.value, body: e.target.value } })
                    }
                  />
                )}
              </Field>
              <label className="flex items-center gap-2">
                <input
                  type="checkbox"
                  checked={edit.value.channel === "private"}
                  onChange={(e) =>
                    setEdit({
                      ...edit,
                      value: { ...edit.value, channel: e.target.checked ? "private" : "public" },
                    })
                  }
                />
                Private email only
              </label>
              {!valid && edit.value.name && edit.value.body && (
                <p role="alert">
                  Use a unique name and neutral text without email addresses or placeholders.
                </p>
              )}
              <Button
                size="sm"
                disabled={!valid || busy || disabled || !!error}
                onClick={() => void request(next)}
              >
                Save team template
              </Button>
              <Button size="sm" variant="ghost" onClick={() => setEdit(undefined)}>
                Cancel edit
              </Button>
            </div>
          )}
        </>
      )}
      {error && <p role="alert">{error}</p>}
      {library && (
        <Button size="sm" variant="ghost" onClick={() => void request()}>
          {edit ? "Discard edit and reload" : "Refresh templates"}
        </Button>
      )}
      {busy && <p role="status">Checking templates…</p>}
    </fieldset>
  );
}
