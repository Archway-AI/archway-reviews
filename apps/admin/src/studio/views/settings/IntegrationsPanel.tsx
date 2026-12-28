import { Badge, Button, Switch } from "@archwayai/ui";
import { useId, useState } from "react";
import { isUuid } from "../../../../../../src/domain/uuid.ts";
import type {
  AdminFlowActionRun,
  AdminIntegrationConnector,
  AdminIntegrationDelivery,
  AdminIntegrationTestResult,
  AdminMcpManifest,
  AdminOutboundWebhookDelivery,
  AdminOutboundWebhookEndpoint,
  AdminSaveIntegrationInput,
} from "../../../client.ts";
import {
  FLOW_ACTION_HANDLES,
  HELPDESK_FTC_REMINDER,
  HELPDESK_KINDS,
  HELPDESK_TRIGGERS,
  INTEGRATION_CREDENTIAL_LABELS,
  INTEGRATION_KINDS,
  LOW_RATING_MAX,
  LOYALTY_PROVIDERS,
  MAX_INTEGRATION_CREDENTIAL_LENGTH,
  validateIntegrationSettings,
  type FlowActionHandle,
  type HelpdeskKind,
  type IntegrationAction,
  type IntegrationDeliveryStatus,
  type IntegrationKind,
} from "../../../integrations.ts";
import { storeIdParam, studioHref } from "../../routes.ts";
import { useAction, useResource, useStudio, useTenant } from "../../runtime.tsx";
import { isShopifyHostParam, isShopifyShopDomain } from "../../session.ts";
import { DeliverySnapshot } from "./DeliverySnapshot.tsx";
import {
  CopyField,
  Field,
  inputClass,
  Mono,
  ResourceView,
  SectionCard,
  TechnicalDetails,
  useStoreTime,
} from "../../ui.tsx";

/** Mirrors `OUTBOUND_WEBHOOK_TOPICS` in src/domain/outbound-webhooks.ts; a test keeps them equal. */
export const WEBHOOK_TOPICS = [
  "review.submitted",
  "review.published",
  "review.rejected",
  "question.submitted",
  "question.published",
  "answer.published",
  "checkout.experiment_converted",
  "incentive.issued",
  "moderation.sla_breached",
  "moderation.flagged_day_3",
  "moderation.flagged_day_10",
  "moderation.abuse_reported",
] as const;

const TOPIC_LABELS: Readonly<Record<(typeof WEBHOOK_TOPICS)[number], string>> = {
  "review.submitted": "Review submitted",
  "review.published": "Review published",
  "review.rejected": "Review rejected",
  "question.submitted": "Question submitted",
  "question.published": "Question published",
  "answer.published": "Answer published",
  "checkout.experiment_converted": "Checkout experiment converted",
  "incentive.issued": "Incentive issued",
  "moderation.sla_breached": "Decision target missed",
  "moderation.flagged_day_3": "Flagged review waiting 3 days",
  "moderation.flagged_day_10": "Flagged review waiting 10 days",
  "moderation.abuse_reported": "Shoppers reported a review",
};

/** Source: extensions/flow-triggers/shopify.extension.toml. None carries a rating or sentiment. */
export const FLOW_TRIGGERS = [
  {
    name: "Review submitted",
    description: "A customer submitted a product review. Moderation has not finished yet.",
  },
  {
    name: "Review published",
    description: "A product review passed moderation and is now public.",
  },
  {
    name: "Product question submitted",
    description: "A shopper asked a question about a product.",
  },
  {
    name: "Checkout experiment converted",
    description: "An order completed in a checkout social-proof experiment.",
  },
] as const;

export function webhookUrlError(raw: string): string | null {
  const value = raw.trim();
  if (!value) return "Enter the https address that should receive events.";
  const url = URL.parse(value);
  if (!url || url.protocol !== "https:") return "Use a full https:// address.";
  if (url.username || url.password) return "Remove the username and password from the address.";
  return null;
}

export function WebhookSecretBanner(props: {
  readonly url: string;
  readonly secret: string;
  readonly onDismiss: () => void;
}) {
  return (
    <div
      role="status"
      data-webhook-secret=""
      className="min-w-0 space-y-3 rounded-ds-md border border-ds-line bg-ds-accent-soft p-4 text-sm"
    >
      <div className="min-w-0">
        <p className="font-medium text-ds-foreground">
          Endpoint added. Copy your signing secret now.
        </p>
        <p className="text-ds-muted [overflow-wrap:anywhere]">
          This secret won&apos;t be shown again. Use it to check that events sent to {props.url}{" "}
          really come from Reviews.
        </p>
      </div>
      <CopyField label="Signing secret" value={props.secret} />
      <Button size="sm" variant="secondary" onClick={props.onDismiss}>
        I&apos;ve saved it
      </Button>
    </div>
  );
}

function AddEndpointForm(props: { readonly onCreated: (url: string, secret: string) => void }) {
  const { client } = useStudio();
  const [url, setUrl] = useState("");
  const [topics, setTopics] = useState<readonly string[]>([]);
  const [enabled, setEnabled] = useState(true);
  const [touched, setTouched] = useState(false);
  const urlError = webhookUrlError(url);
  const topicError = topics.length === 0 ? "Choose at least one event." : null;
  const create = useAction(
    (input: { url: string; topics: readonly string[]; enabled: boolean }) =>
      client.createOutboundWebhook(input),
    {
      success: "Webhook endpoint added",
      onSuccess: (result) => {
        props.onCreated(result.endpoint.url, result.signingSecret);
        setUrl("");
        setTopics([]);
        setTouched(false);
      },
    },
  );
  return (
    <form
      className="min-w-0 space-y-4"
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        setTouched(true);
        if (urlError || topicError) return;
        void create.run({ url: url.trim(), topics, enabled });
      }}
    >
      <Field
        label="Endpoint address"
        hint="Events are sent here as signed HTTPS requests."
        error={touched ? urlError : null}
      >
        {(id) => (
          <input
            id={id}
            type="url"
            autoComplete="off"
            placeholder="https://hooks.fieldworkgoods.example.com/reviews"
            className={inputClass}
            value={url}
            aria-invalid={touched && urlError !== null}
            onChange={(event) => setUrl(event.target.value)}
          />
        )}
      </Field>
      <fieldset className="min-w-0 space-y-2">
        <legend className="text-[0.8125rem] font-medium text-ds-foreground">Events to send</legend>
        <div className="grid min-w-0 gap-2 sm:grid-cols-2">
          {WEBHOOK_TOPICS.map((topic) => (
            <label
              key={topic}
              className="flex min-w-0 items-start gap-2 rounded-ds-sm border border-ds-line bg-ds-card p-2 text-sm"
            >
              <input
                type="checkbox"
                className="mt-0.5"
                checked={topics.includes(topic)}
                onChange={(event) =>
                  setTopics(
                    event.target.checked ? [...topics, topic] : topics.filter((t) => t !== topic),
                  )
                }
              />
              <span className="min-w-0">
                <span className="block text-ds-foreground">{TOPIC_LABELS[topic]}</span>
                <span className="block font-mono text-xs break-all text-ds-dim">{topic}</span>
              </span>
            </label>
          ))}
        </div>
        {touched && topicError ? (
          <p role="alert" className="text-xs text-ds-danger">
            {topicError}
          </p>
        ) : null}
      </fieldset>
      <div className="flex items-center gap-3">
        <Switch id="webhook-enabled" checked={enabled} onCheckedChange={setEnabled} />
        <label htmlFor="webhook-enabled" className="text-sm text-ds-foreground">
          Send events right away
        </label>
      </div>
      <Button type="submit" variant="primary" size="sm" disabled={create.disabled}>
        {create.pending ? "Adding…" : "Add endpoint"}
      </Button>
    </form>
  );
}

function EndpointRow(props: { readonly endpoint: AdminOutboundWebhookEndpoint }) {
  const { client } = useStudio();
  const [confirming, setConfirming] = useState(false);
  const remove = useAction(() => client.deleteOutboundWebhook(props.endpoint.id), {
    success: "Webhook endpoint removed",
  });
  const { endpoint } = props;
  return (
    <li className="min-w-0 space-y-2 rounded-ds-md border border-ds-line bg-ds-card p-3">
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
        <p className="min-w-0 text-sm font-medium break-all text-ds-foreground">{endpoint.url}</p>
        <Badge tone={endpoint.enabled ? "ok" : "neutral"}>
          {endpoint.enabled ? "On" : "Paused"}
        </Badge>
      </div>
      <div className="flex min-w-0 flex-wrap gap-1.5">
        {endpoint.topics.map((topic) => (
          <Badge key={topic} tone="neutral">
            {TOPIC_LABELS[topic as keyof typeof TOPIC_LABELS] ?? topic}
          </Badge>
        ))}
      </div>
      {confirming ? (
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <span className="text-ds-foreground">Remove this endpoint? Events stop going to it.</span>
          <Button
            size="sm"
            variant="danger"
            disabled={remove.disabled}
            onClick={() => void remove.run()}
          >
            {remove.pending ? "Removing…" : "Remove endpoint"}
          </Button>
          <Button size="sm" variant="ghost" onClick={() => setConfirming(false)}>
            Keep it
          </Button>
        </div>
      ) : (
        <Button size="sm" variant="secondary" onClick={() => setConfirming(true)}>
          Remove
        </Button>
      )}
    </li>
  );
}

const DELIVERY_TONE = {
  delivered: "ok",
  pending: "warn",
  skipped: "neutral",
  dead_letter: "err",
} as const satisfies Readonly<Record<IntegrationDeliveryStatus, string>>;
const DELIVERY_LABEL = {
  delivered: "Delivered",
  pending: "Pending",
  skipped: "Skipped",
  dead_letter: "Failed",
} as const satisfies Readonly<Record<IntegrationDeliveryStatus, string>>;

function DeliveryCells({
  delivery,
  formatTime,
  retryAt,
}: {
  delivery: AdminIntegrationDelivery | AdminOutboundWebhookDelivery;
  formatTime: (value: Date) => string;
  retryAt?: Date | null | undefined;
}) {
  const queued = delivery.status === "pending" && delivery.attempts === 0;
  return (
    <>
      <td className="py-1.5 pr-3 whitespace-nowrap">
        <Badge className="whitespace-nowrap" tone={DELIVERY_TONE[delivery.status]}>
          {queued ? "Queued" : DELIVERY_LABEL[delivery.status]}
        </Badge>
      </td>
      <td className="py-1.5 pr-3">{delivery.attempts}</td>
      <td className="py-1.5 pr-3 [overflow-wrap:anywhere]">
        {delivery.lastStatusCode ?? "-"}
        {delivery.lastError ? (
          <span className="block text-xs text-ds-muted">{delivery.lastError}</span>
        ) : null}
      </td>
      <td className="py-1.5">
        Created{" "}
        <time dateTime={delivery.createdAt.toISOString()}>{formatTime(delivery.createdAt)}</time>
        {delivery.status === "delivered" && delivery.deliveredAt ? (
          <div>
            Delivered{" "}
            <time dateTime={delivery.deliveredAt.toISOString()}>
              {formatTime(delivery.deliveredAt)}
            </time>
          </div>
        ) : null}
        {delivery.status === "pending" && delivery.attempts > 0 && retryAt ? (
          <div>
            Eligible to retry from{" "}
            <time dateTime={retryAt.toISOString()}>{formatTime(retryAt)}</time>
          </div>
        ) : null}
      </td>
    </>
  );
}

export function DeliveryLog(props: {
  readonly deliveries: readonly AdminOutboundWebhookDelivery[];
}) {
  const formatTime = useStoreTime("long");
  if (props.deliveries.length === 0)
    return (
      <p className="text-sm text-ds-muted">No deliveries yet. Events appear here when queued.</p>
    );
  return (
    <div
      className="min-w-0 overflow-x-auto"
      role="region"
      aria-label="Webhook deliveries"
      tabIndex={0}
    >
      <table className="w-full min-w-[32rem] text-left text-sm">
        <thead>
          <tr className="text-xs text-ds-muted">
            <th scope="col" className="py-1 pr-3 font-medium">
              Event
            </th>
            <th scope="col" className="py-1 pr-3 font-medium">
              Status
            </th>
            <th scope="col" className="py-1 pr-3 font-medium">
              Attempts
            </th>
            <th scope="col" className="py-1 pr-3 font-medium">
              Response
            </th>
            <th scope="col" className="py-1 font-medium">
              Timing
            </th>
          </tr>
        </thead>
        <tbody className="tabular-nums">
          {props.deliveries.map((delivery) => (
            <tr key={delivery.id} className="border-t border-ds-line align-top">
              <td className="py-1.5 pr-3">{TOPIC_LABELS[delivery.topic] ?? delivery.topic}</td>
              <DeliveryCells delivery={delivery} formatTime={formatTime} />
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function WebhooksCard() {
  const { client } = useStudio();
  const [revealed, setRevealed] = useState<{
    readonly url: string;
    readonly secret: string;
  } | null>(null);
  const endpoints = useResource("listOutboundWebhooks", () => client.listOutboundWebhooks());
  const deliveries = useResource('listWebhookDeliveries:{"limit":25}', () =>
    client.listWebhookDeliveries({ limit: 25 }),
  );
  return (
    <>
      <SectionCard
        title="Outbound webhooks"
        description="Send review and question events to your own systems."
      >
        {revealed ? (
          <WebhookSecretBanner
            url={revealed.url}
            secret={revealed.secret}
            onDismiss={() => setRevealed(null)}
          />
        ) : null}
        <ResourceView resource={endpoints} label="webhook endpoints">
          {(list) =>
            list.length === 0 ? (
              <p className="text-sm text-ds-muted">No endpoints yet. Add one below.</p>
            ) : (
              <ul className="min-w-0 space-y-2">
                {list.map((endpoint) => (
                  <EndpointRow key={endpoint.id} endpoint={endpoint} />
                ))}
              </ul>
            )
          }
        </ResourceView>
      </SectionCard>
      <SectionCard
        title="Add endpoint"
        description="Choose where events go and which ones to send."
      >
        <AddEndpointForm onCreated={(url, secret) => setRevealed({ url, secret })} />
      </SectionCard>
      <SectionCard
        title="Delivery log"
        description="The latest 25 webhook deliveries to your endpoints."
      >
        <ResourceView resource={deliveries} label="deliveries">
          {(list) => <DeliveryLog deliveries={list} />}
        </ResourceView>
      </SectionCard>
    </>
  );
}

/** Source: the Flow action handles in extensions/flow-actions. Every action keeps the consent and FTC checks of its own service. */
export const FLOW_ACTIONS: Readonly<
  Record<FlowActionHandle, { readonly name: string; readonly description: string }>
> = {
  "send-review-request": {
    name: "Send review request",
    description:
      "Schedules a review request for an order. Consent, unsubscribes and duplicate checks still apply.",
  },
  "issue-review-incentive": {
    name: "Issue review incentive",
    description:
      "Gives a verified reviewer your thank-you reward. The reward is the same for every rating.",
  },
  "refresh-ai-summary": {
    name: "Refresh AI summary",
    description: "Rebuilds a product's AI review summary.",
  },
};

function FlowCard() {
  return (
    <SectionCard
      title="Shopify Flow"
      description="Use these triggers and actions in Shopify Flow to automate follow-ups. None of the triggers include a star rating or sentiment, so workflows can't favor happy reviewers."
    >
      <div className="min-w-0 space-y-2">
        <h3 className="text-[0.8125rem] font-medium text-ds-foreground">Triggers</h3>
        <ul className="min-w-0 space-y-2">
          {FLOW_TRIGGERS.map((trigger) => (
            <li
              key={trigger.name}
              className="min-w-0 rounded-ds-md border border-ds-line bg-ds-card p-3"
            >
              <p className="text-sm font-medium text-ds-foreground">{trigger.name}</p>
              <p className="text-sm text-ds-muted">{trigger.description}</p>
            </li>
          ))}
        </ul>
      </div>
      <div className="min-w-0 space-y-2">
        <h3 className="text-[0.8125rem] font-medium text-ds-foreground">Actions</h3>
        <ul className="min-w-0 space-y-2">
          {FLOW_ACTION_HANDLES.map((handle) => (
            <li key={handle} className="min-w-0 rounded-ds-md border border-ds-line bg-ds-card p-3">
              <p className="text-sm font-medium text-ds-foreground">{FLOW_ACTIONS[handle].name}</p>
              <p className="text-sm text-ds-muted">{FLOW_ACTIONS[handle].description}</p>
            </li>
          ))}
        </ul>
      </div>
    </SectionCard>
  );
}

const FLOW_RUN_TONE = {
  running: "neutral",
  completed: "ok",
  accepted: "neutral",
  rejected: "warn",
} as const;
const FLOW_RUN_LABEL = {
  running: "Running",
  completed: "Completed",
  accepted: "Accepted",
  rejected: "Rejected",
} as const;

export function FlowRunLog(props: { readonly runs: readonly AdminFlowActionRun[] }) {
  const formatTime = useStoreTime();
  if (props.runs.length === 0)
    return (
      <p className="text-sm text-ds-muted">
        No runs yet. Actions appear here after a Flow workflow calls them.
      </p>
    );
  return (
    <div className="min-w-0 overflow-x-auto">
      <table className="w-full min-w-[28rem] text-left text-sm">
        <thead>
          <tr className="text-xs text-ds-muted">
            <th scope="col" className="py-1 pr-3 font-medium">
              Action
            </th>
            <th scope="col" className="py-1 pr-3 font-medium">
              Status
            </th>
            <th scope="col" className="py-1 pr-3 font-medium">
              Detail
            </th>
            <th scope="col" className="py-1 font-medium">
              Ran
            </th>
          </tr>
        </thead>
        <tbody className="tabular-nums">
          {props.runs.map((run) => (
            <tr key={run.actionRunId} className="border-t border-ds-line align-top">
              <td className="py-1.5 pr-3">{FLOW_ACTIONS[run.handle].name}</td>
              <td className="py-1.5 pr-3 whitespace-nowrap">
                <Badge className="whitespace-nowrap" tone={FLOW_RUN_TONE[run.status]}>
                  {FLOW_RUN_LABEL[run.status]}
                </Badge>
              </td>
              <td className="py-1.5 pr-3 [overflow-wrap:anywhere]">
                {typeof run.result.reason === "string" ? run.result.reason : "-"}
              </td>
              <td className="py-1.5">{formatTime(run.createdAt)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function FlowRunsCard() {
  const { client } = useStudio();
  const runs = useResource('listFlowActionRuns:{"limit":25}', () =>
    client.listFlowActionRuns({ limit: 25 }),
  );
  return (
    <SectionCard
      title="Flow action runs"
      description="The latest 25 times Shopify Flow ran an action."
    >
      <ResourceView resource={runs} label="Flow action runs">
        {(list) => <FlowRunLog runs={list} />}
      </ResourceView>
    </SectionCard>
  );
}

// ---------------------------------------------------------------------------------------------
// Ecosystem connectors: Klaviyo, helpdesk routing and the loyalty points hook
// ---------------------------------------------------------------------------------------------

const CONNECTORS_KEY = "listIntegrations";

function useConnectors() {
  const { client } = useStudio();
  return useResource(CONNECTORS_KEY, () => client.listIntegrations());
}

function connectorOf(
  list: readonly AdminIntegrationConnector[],
  kind: IntegrationKind,
): AdminIntegrationConnector | undefined {
  return list.find((connector) => connector.kind === kind);
}

/** A form resets from the server copy after every save or removal, so it never shows stale input. */
function formKey(kind: IntegrationKind, connector: AdminIntegrationConnector | undefined): string {
  return `${kind}:${connector?.id ?? "new"}:${connector?.updatedAt.getTime() ?? 0}`;
}

export const HELPDESK_PROVIDER_LABELS: Readonly<Record<HelpdeskKind, string>> = {
  archway_helpdesk: "Archway Helpdesk",
  gorgias: "Gorgias",
  zendesk: "Zendesk",
};

export const HELPDESK_TRIGGER_LABELS = {
  all_published: "All published reviews",
  low_rating_published: `Published reviews rated ${LOW_RATING_MAX}★ or lower`,
  new_question: "New questions",
} as const satisfies Readonly<Record<(typeof HELPDESK_TRIGGERS)[number], string>>;

export const LOYALTY_PROVIDER_LABELS = {
  loyaltylion: "LoyaltyLion",
  smile: "Smile",
  yotpo_loyalty: "Yotpo Loyalty",
  archway_loyalty: "Archway Loyalty",
  custom: "Custom endpoint",
} as const satisfies Readonly<Record<(typeof LOYALTY_PROVIDERS)[number], string>>;

const CONNECTOR_NAMES: Readonly<Record<IntegrationKind, string>> = {
  klaviyo: "Klaviyo",
  ...HELPDESK_PROVIDER_LABELS,
  loyalty: "Loyalty points",
};

/** Blank is fine: it keeps the saved credential. The server holds the final say. */
export function credentialError(raw: string): string | null {
  if (raw === "") return null;
  if (raw.length > MAX_INTEGRATION_CREDENTIAL_LENGTH) return "That is too long to be a key.";
  // eslint-disable-next-line no-control-regex
  if (/[^\x20-\x7e]/.test(raw)) return "Use plain letters, numbers and symbols only.";
  return null;
}

function useConnectorActions(kind: IntegrationKind) {
  const { client } = useStudio();
  const name = CONNECTOR_NAMES[kind];
  const [testResult, setTestResult] = useState<AdminIntegrationTestResult | null>(null);
  // The typed key leaves the page as soon as it is saved; only "Key saved" stays.
  const [credential, setCredential] = useState("");
  const save = useAction(
    (input: AdminSaveIntegrationInput) => client.saveIntegration(kind, input),
    { success: `${name} saved`, onSuccess: () => setCredential("") },
  );
  const test = useAction(() => client.testIntegration(kind), {
    invalidate: false,
    onSuccess: setTestResult,
  });
  const remove = useAction(() => client.deleteIntegration(kind), {
    success: `${name} removed`,
  });
  return { name, save, test, remove, testResult, credential, setCredential };
}

function TestResultNotice(props: { readonly result: AdminIntegrationTestResult }) {
  const { result } = props;
  return (
    <div
      role="status"
      data-integration-test=""
      className="min-w-0 rounded-ds-md border border-ds-line bg-ds-card p-3 text-sm [overflow-wrap:anywhere]"
    >
      <p className="font-medium text-ds-foreground">
        {result.ok ? "Connection works." : "Connection failed."}
        {result.statusCode !== null ? ` The service answered ${result.statusCode}.` : ""}
      </p>
      {result.error ? <p className="text-ds-muted">{result.error}</p> : null}
      {result.shadow ? (
        <p className="text-ds-muted">
          Shadow mode is on, so this check did not send anything to the service.
        </p>
      ) : null}
    </div>
  );
}

function CredentialField(props: {
  readonly kind: IntegrationKind;
  readonly saved: boolean;
  readonly value: string;
  readonly error: string | null;
  readonly onChange: (value: string) => void;
}) {
  return (
    <div className="min-w-0 space-y-1.5">
      <Field
        label={INTEGRATION_CREDENTIAL_LABELS[props.kind]}
        hint={
          props.saved
            ? "Leave blank to keep the saved key, or paste a new one to replace it."
            : "Stored encrypted. It is never shown again."
        }
        error={props.error}
      >
        {(id) => (
          <input
            id={id}
            type="password"
            autoComplete="new-password"
            spellCheck={false}
            className={inputClass}
            value={props.value}
            aria-invalid={props.error !== null}
            onChange={(event) => props.onChange(event.target.value)}
          />
        )}
      </Field>
      {props.saved ? <Badge tone="ok">Key saved</Badge> : null}
    </div>
  );
}

function ConnectorFooter(props: {
  readonly connector: AdminIntegrationConnector | undefined;
  readonly actions: ReturnType<typeof useConnectorActions>;
}) {
  const { connector, actions } = props;
  const [confirming, setConfirming] = useState(false);
  return (
    <div className="min-w-0 space-y-3">
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <Button type="submit" variant="primary" size="sm" disabled={actions.save.disabled}>
          {actions.save.pending ? "Saving…" : "Save"}
        </Button>
        <Button
          type="button"
          variant="secondary"
          size="sm"
          disabled={connector === undefined || actions.test.disabled}
          onClick={() => void actions.test.run()}
        >
          {actions.test.pending ? "Testing…" : "Test connection"}
        </Button>
        {connector !== undefined && !confirming ? (
          <Button type="button" variant="secondary" size="sm" onClick={() => setConfirming(true)}>
            Remove
          </Button>
        ) : null}
      </div>
      {connector === undefined ? (
        <p className="text-xs text-ds-muted">Save first, then you can test the connection.</p>
      ) : null}
      {confirming ? (
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <span className="text-ds-foreground">
            Remove {actions.name}? Reviews will delete this connection and its delivery log.
            Removing it does not revoke the provider key. To keep up to 200 recent deliveries,
            select {actions.name} in the connector delivery log and export before removing it.
          </span>
          <Button
            type="button"
            size="sm"
            variant="danger"
            disabled={actions.remove.disabled}
            onClick={() => void actions.remove.run()}
          >
            {actions.remove.pending ? "Removing…" : `Remove ${actions.name}`}
          </Button>
          <Button type="button" size="sm" variant="ghost" onClick={() => setConfirming(false)}>
            Keep it
          </Button>
        </div>
      ) : null}
      {actions.testResult ? <TestResultNotice result={actions.testResult} /> : null}
    </div>
  );
}

function EnabledSwitch(props: {
  readonly label: string;
  readonly checked: boolean;
  readonly onChange: (value: boolean) => void;
}) {
  const id = useId();
  return (
    <div className="flex items-center gap-3">
      <Switch id={id} checked={props.checked} onCheckedChange={props.onChange} />
      <label htmlFor={id} className="text-sm text-ds-foreground">
        {props.label}
      </label>
    </div>
  );
}

function ConnectorStatusBadge(props: {
  readonly connector: AdminIntegrationConnector | undefined;
}) {
  if (props.connector === undefined) return <Badge tone="neutral">Not set up</Badge>;
  return (
    <Badge tone={props.connector.enabled ? "ok" : "neutral"}>
      {props.connector.enabled ? "On" : "Off"}
    </Badge>
  );
}

/** Builds the save request. A blank credential is left out, so the saved one stays. */
function saveInput(
  enabled: boolean,
  settings: AdminSaveIntegrationInput["settings"],
  credential: string,
): AdminSaveIntegrationInput {
  return credential === "" ? { enabled, settings } : { enabled, settings, credential };
}

function KlaviyoForm(props: { readonly connector: AdminIntegrationConnector | undefined }) {
  const { connector } = props;
  const actions = useConnectorActions("klaviyo");
  const saved = connector?.kind === "klaviyo" ? connector.settings : null;
  const [enabled, setEnabled] = useState(connector?.enabled ?? true);
  const [sync, setSync] = useState(saved?.syncProfileAttributes ?? false);
  const { credential, setCredential } = actions;
  const [touched, setTouched] = useState(false);
  const secret = credential.trim();
  const secretError = touched ? credentialError(secret) : null;
  const needsKey = connector?.credentialSet !== true && secret === "";
  return (
    <form
      className="min-w-0 space-y-4"
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        setTouched(true);
        if (needsKey) return;
        if (credentialError(secret) !== null) return;
        void actions.save.run(saveInput(enabled, { syncProfileAttributes: sync }, secret));
      }}
    >
      <EnabledSwitch label="Send events to Klaviyo" checked={enabled} onChange={setEnabled} />
      <EnabledSwitch
        label="Sync custom buyer attributes to profiles"
        checked={sync}
        onChange={setSync}
      />
      <CredentialField
        kind="klaviyo"
        saved={connector?.credentialSet === true}
        value={credential}
        error={secretError ?? (touched && needsKey ? "Paste your Klaviyo private API key." : null)}
        onChange={setCredential}
      />
      <ConnectorFooter connector={connector} actions={actions} />
    </form>
  );
}

function KlaviyoCard() {
  const connectors = useConnectors();
  return (
    <SectionCard
      title="Klaviyo profile sync"
      description="Send review and question events to Klaviyo as events on the reviewer's profile. Events never include a star rating, so flows can't favor happy reviewers."
      badge={
        connectors.status === "ready" ? (
          <ConnectorStatusBadge connector={connectorOf(connectors.data, "klaviyo")} />
        ) : null
      }
    >
      <ResourceView resource={connectors} label="Klaviyo settings">
        {(list) => {
          const connector = connectorOf(list, "klaviyo");
          return <KlaviyoForm key={formKey("klaviyo", connector)} connector={connector} />;
        }}
      </ResourceView>
    </SectionCard>
  );
}

type HelpdeskValues = {
  triggerOn: string;
  endpointUrl: string;
  account: string;
  subdomain: string;
  apiUserEmail: string;
};

function helpdeskValues(connector: AdminIntegrationConnector | undefined): HelpdeskValues {
  const values: HelpdeskValues = {
    triggerOn: "all_published",
    endpointUrl: "",
    account: "",
    subdomain: "",
    apiUserEmail: "",
  };
  if (connector === undefined) return values;
  switch (connector.kind) {
    case "archway_helpdesk":
      return { ...values, ...connector.settings };
    case "gorgias":
      return { ...values, ...connector.settings };
    case "zendesk":
      return { ...values, ...connector.settings };
    default:
      return values;
  }
}

const HELPDESK_PICK: Readonly<Record<HelpdeskKind, readonly (keyof HelpdeskValues)[]>> = {
  archway_helpdesk: ["triggerOn", "endpointUrl"],
  gorgias: ["triggerOn", "account", "apiUserEmail"],
  zendesk: ["triggerOn", "subdomain", "apiUserEmail"],
};

function HelpdeskForm(props: {
  readonly kind: HelpdeskKind;
  readonly connector: AdminIntegrationConnector | undefined;
}) {
  const { kind, connector } = props;
  const actions = useConnectorActions(kind);
  const [enabled, setEnabled] = useState(connector?.enabled ?? true);
  const [values, setValues] = useState(() => helpdeskValues(connector));
  const { credential, setCredential } = actions;
  const [touched, setTouched] = useState(false);
  const set = (key: keyof HelpdeskValues, value: string) =>
    setValues((current) => ({ ...current, [key]: value }));
  const secret = credential.trim();
  const picked = Object.fromEntries(HELPDESK_PICK[kind].map((key) => [key, values[key]]));
  const checked = validateIntegrationSettings(kind, picked);
  const errors = touched && !checked.ok ? checked.errors : {};
  const secretError = touched ? credentialError(secret) : null;
  const needsKey = connector?.credentialSet !== true && secret === "";
  const text = (key: keyof HelpdeskValues, label: string, placeholder: string, hint?: string) => (
    <Field label={label} hint={hint ?? ""} error={errors[key] ?? null}>
      {(id) => (
        <input
          id={id}
          autoComplete="off"
          spellCheck={false}
          placeholder={placeholder}
          className={inputClass}
          value={values[key]}
          aria-invalid={errors[key] !== undefined}
          onChange={(event) => set(key, event.target.value)}
        />
      )}
    </Field>
  );
  return (
    <form
      className="min-w-0 space-y-4"
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        setTouched(true);
        if (needsKey) return;
        if (!checked.ok || credentialError(secret) !== null) return;
        void actions.save.run(saveInput(enabled, checked.settings, secret));
      }}
    >
      <EnabledSwitch
        label={`Create tickets in ${HELPDESK_PROVIDER_LABELS[kind]}`}
        checked={enabled}
        onChange={setEnabled}
      />
      <Field
        label="Create a ticket for"
        hint="Tickets are created only after a review is published. They never hold, delay or change the review."
        error={errors.triggerOn ?? null}
      >
        {(id) => (
          <select
            id={id}
            className={inputClass}
            value={values.triggerOn}
            onChange={(event) => set("triggerOn", event.target.value)}
          >
            {HELPDESK_TRIGGERS.map((trigger) => (
              <option key={trigger} value={trigger}>
                {HELPDESK_TRIGGER_LABELS[trigger]}
              </option>
            ))}
          </select>
        )}
      </Field>
      {values.triggerOn === "low_rating_published" ? (
        <p className="text-sm text-ds-muted">
          A review rated {LOW_RATING_MAX}★ or lower opens a ticket only after it is published.
          Publication never waits for the ticket, and the ticket never changes the review.
        </p>
      ) : null}
      {kind === "archway_helpdesk"
        ? text(
            "endpointUrl",
            "Endpoint URL",
            "https://helpdesk.example.com/tickets",
            "Tickets are sent here as signed HTTPS requests.",
          )
        : null}
      {kind === "gorgias"
        ? text("account", "Gorgias account", "acme", "The acme of acme.gorgias.com.")
        : null}
      {kind === "zendesk"
        ? text("subdomain", "Zendesk subdomain", "acme", "The acme of acme.zendesk.com.")
        : null}
      {kind === "gorgias" || kind === "zendesk"
        ? text("apiUserEmail", "API user email", "support@example.com")
        : null}
      <CredentialField
        kind={kind}
        saved={connector?.credentialSet === true}
        value={credential}
        error={
          secretError ??
          (touched && needsKey ? `Paste your ${INTEGRATION_CREDENTIAL_LABELS[kind]}.` : null)
        }
        onChange={setCredential}
      />
      <ConnectorFooter connector={connector} actions={actions} />
    </form>
  );
}

function HelpdeskCard() {
  const connectors = useConnectors();
  const [picked, setPicked] = useState<HelpdeskKind | null>(null);
  const providerId = useId();
  return (
    <SectionCard
      title="Helpdesk routing"
      description="Open a support ticket when a published review or a new question needs a person. Each provider is its own connection."
      badge={
        connectors.status === "ready" ? (
          <ConnectorStatusBadge
            connector={connectorOf(connectors.data, picked ?? firstHelpdesk(connectors.data))}
          />
        ) : null
      }
    >
      <div
        data-helpdesk-reminder=""
        className="min-w-0 rounded-ds-md border border-ds-line bg-ds-accent-soft p-3 text-sm text-ds-foreground [overflow-wrap:anywhere]"
      >
        <p>{HELPDESK_FTC_REMINDER}</p>
        <p className="mt-1 text-xs text-ds-muted">
          This line is printed on every ticket. Each ticket links back to the review in Studio.
        </p>
      </div>
      <ResourceView resource={connectors} label="helpdesk settings">
        {(list) => {
          const kind = picked ?? firstHelpdesk(list);
          const connector = connectorOf(list, kind);
          return (
            <div className="min-w-0 space-y-4">
              <div className="min-w-0 space-y-1.5">
                <label
                  htmlFor={providerId}
                  className="block text-[0.8125rem] font-medium text-ds-foreground"
                >
                  Provider
                </label>
                <select
                  id={providerId}
                  className={inputClass}
                  value={kind}
                  onChange={(event) => setPicked(event.target.value as HelpdeskKind)}
                >
                  {HELPDESK_KINDS.map((option) => (
                    <option key={option} value={option}>
                      {HELPDESK_PROVIDER_LABELS[option]}
                      {connectorOf(list, option) ? " (set up)" : ""}
                    </option>
                  ))}
                </select>
              </div>
              <HelpdeskForm key={formKey(kind, connector)} kind={kind} connector={connector} />
            </div>
          );
        }}
      </ResourceView>
    </SectionCard>
  );
}

function firstHelpdesk(list: readonly AdminIntegrationConnector[]): HelpdeskKind {
  return HELPDESK_KINDS.find((kind) => connectorOf(list, kind) !== undefined) ?? "archway_helpdesk";
}

function LoyaltyForm(props: { readonly connector: AdminIntegrationConnector | undefined }) {
  const { connector } = props;
  const actions = useConnectorActions("loyalty");
  const saved = connector?.kind === "loyalty" ? connector.settings : null;
  const [enabled, setEnabled] = useState(connector?.enabled ?? true);
  const [provider, setProvider] = useState<string>(saved?.provider ?? "loyaltylion");
  const [endpointUrl, setEndpointUrl] = useState(saved?.endpointUrl ?? "");
  const { credential, setCredential } = actions;
  const [touched, setTouched] = useState(false);
  const secret = credential.trim();
  const checked = validateIntegrationSettings("loyalty", { provider, endpointUrl });
  const errors = touched && !checked.ok ? checked.errors : {};
  const secretError = touched ? credentialError(secret) : null;
  const needsKey = connector?.credentialSet !== true && secret === "";
  return (
    <form
      className="min-w-0 space-y-4"
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        setTouched(true);
        if (needsKey) return;
        if (!checked.ok || credentialError(secret) !== null) return;
        void actions.save.run(saveInput(enabled, checked.settings, secret));
      }}
    >
      <EnabledSwitch label="Award loyalty points" checked={enabled} onChange={setEnabled} />
      <Field label="Provider" error={errors.provider ?? null}>
        {(id) => (
          <select
            id={id}
            className={inputClass}
            value={provider}
            onChange={(event) => setProvider(event.target.value)}
          >
            {LOYALTY_PROVIDERS.map((option) => (
              <option key={option} value={option}>
                {LOYALTY_PROVIDER_LABELS[option]}
              </option>
            ))}
          </select>
        )}
      </Field>
      <Field
        label="Endpoint URL"
        hint="Point awards are sent here as signed HTTPS requests."
        error={errors.endpointUrl ?? null}
      >
        {(id) => (
          <input
            id={id}
            type="url"
            autoComplete="off"
            placeholder="https://loyalty.example.com/points"
            className={inputClass}
            value={endpointUrl}
            aria-invalid={errors.endpointUrl !== undefined}
            onChange={(event) => setEndpointUrl(event.target.value)}
          />
        )}
      </Field>
      <CredentialField
        kind="loyalty"
        saved={connector?.credentialSet === true}
        value={credential}
        error={
          secretError ?? (touched && needsKey ? "Paste your loyalty webhook signing secret." : null)
        }
        onChange={setCredential}
      />
      <ConnectorFooter connector={connector} actions={actions} />
    </form>
  );
}

function LoyaltyCard() {
  const connectors = useConnectors();
  return (
    <SectionCard
      title="Loyalty points hook"
      description="Give reviewers points in your loyalty program. Every reviewer gets the same points whatever the rating, and the review shows the incentive disclosure."
      badge={
        connectors.status === "ready" ? (
          <ConnectorStatusBadge connector={connectorOf(connectors.data, "loyalty")} />
        ) : null
      }
    >
      <p className="text-sm text-ds-muted">
        To use it, open Requests, then Coupons, and choose &quot;Loyalty points&quot; as the reward.
      </p>
      <ResourceView resource={connectors} label="loyalty settings">
        {(list) => {
          const connector = connectorOf(list, "loyalty");
          return <LoyaltyForm key={formKey("loyalty", connector)} connector={connector} />;
        }}
      </ResourceView>
    </SectionCard>
  );
}

const INTEGRATION_ACTION_LABEL = {
  "klaviyo.event": "Klaviyo event",
  "klaviyo.profile": "Klaviyo profile",
  "helpdesk.ticket": "Helpdesk ticket",
  "loyalty.award": "Loyalty points",
} as const satisfies Readonly<Record<IntegrationAction, string>>;

function DeliveryReviewLink({ reviewId }: { reviewId: string }) {
  const { session } = useStudio();
  const tenant = useTenant();
  if (session.mode === "live" && tenant.state !== "verified") return null;
  const search = typeof window === "undefined" ? "" : window.location.search;
  const params = new URLSearchParams(search);
  const storeId = storeIdParam(search);
  if (params.has("store_id") && !storeId) return null;
  let href = studioHref("reviews", {
    basePath: session.basePath ?? "",
    tab: "published",
    reviewId,
    embedded: session.embedded,
    storeId,
  });
  // A full navigation needs the original Shopify frame. Never forward sign-in parameters.
  if (session.shopifyEmbedded) {
    const shop = params.get("shop");
    const host = params.get("host");
    if (
      params.getAll("shop").length !== 1 ||
      params.getAll("host").length !== 1 ||
      !isShopifyShopDomain(shop) ||
      !isShopifyHostParam(host) ||
      shop !== session.storeDomain ||
      shop !== tenant.store.domain
    )
      return null;
    href += "&" + new URLSearchParams({ shop, host });
  }
  return (
    <>
      {" · "}
      <a className="underline" href={href}>
        Open review
      </a>
    </>
  );
}

export function IntegrationDeliveryLog(props: {
  readonly deliveries: readonly AdminIntegrationDelivery[];
}) {
  const formatTime = useStoreTime("long");
  const { session } = useStudio();
  const base = (session.basePath ?? "").replace(/\/+$/, "");
  if (props.deliveries.length === 0)
    return <p className="text-sm text-ds-muted">No deliveries yet for this selection.</p>;
  return (
    <div
      className="min-w-0 overflow-x-auto"
      role="region"
      aria-label="Connector deliveries"
      tabIndex={0}
    >
      <table className="w-full min-w-[36rem] text-left text-sm">
        <thead>
          <tr className="text-xs text-ds-muted">
            <th scope="col" className="py-1 pr-3 font-medium">
              Connector
            </th>
            <th scope="col" className="py-1 pr-3 font-medium">
              Status
            </th>
            <th scope="col" className="py-1 pr-3 font-medium">
              Attempts
            </th>
            <th scope="col" className="py-1 pr-3 font-medium">
              Response
            </th>
            <th scope="col" className="py-1 font-medium">
              Timing
            </th>
          </tr>
        </thead>
        <tbody className="tabular-nums">
          {props.deliveries.map((delivery) => (
            <tr key={delivery.id} className="border-t border-ds-line align-top">
              <td className="py-1.5 pr-3">
                {CONNECTOR_NAMES[delivery.connectorKind]}
                <span className="block text-xs text-ds-muted">
                  {INTEGRATION_ACTION_LABEL[delivery.action]}
                  {delivery.reviewId && isUuid(delivery.reviewId) ? (
                    <DeliveryReviewLink reviewId={delivery.reviewId} />
                  ) : null}
                  {delivery.questionId ? (
                    <>
                      {" · "}
                      <a
                        className="underline"
                        href={`${base}/reviews?tab=qa&question=${encodeURIComponent(delivery.questionId)}`}
                      >
                        Open question
                      </a>
                    </>
                  ) : null}
                </span>
              </td>
              <DeliveryCells
                delivery={delivery}
                formatTime={formatTime}
                retryAt={delivery.retryAt}
              />
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function IntegrationDeliveriesCard() {
  const { client } = useStudio();
  const [kind, setKind] = useState<IntegrationKind | "">("");
  const filterId = useId();
  const options = { limit: 25, ...(kind === "" ? {} : { kind }) };
  const deliveries = useResource(`listIntegrationDeliveries:${JSON.stringify(options)}`, () =>
    client.listIntegrationDeliveries(options),
  );
  return (
    <SectionCard
      title="Connector delivery log"
      description="The latest 25 connector deliveries. A retry can start at or after the time shown."
    >
      <div className="min-w-0 space-y-1.5">
        <label htmlFor={filterId} className="block text-[0.8125rem] font-medium text-ds-foreground">
          Connector
        </label>
        <select
          id={filterId}
          className={inputClass}
          value={kind}
          onChange={(event) => setKind(event.target.value as IntegrationKind | "")}
        >
          <option value="">All connectors</option>
          {INTEGRATION_KINDS.map((option) => (
            <option key={option} value={option}>
              {CONNECTOR_NAMES[option]}
            </option>
          ))}
        </select>
      </div>
      <ResourceView resource={deliveries} label="connector deliveries">
        {(list) => <IntegrationDeliveryLog deliveries={list} />}
      </ResourceView>
      <DeliverySnapshot kind={kind || null} />
    </SectionCard>
  );
}

export function McpDetails(props: { readonly manifest: AdminMcpManifest }) {
  const { manifest } = props;
  const readOnly = manifest.tools.filter((tool) => tool.readOnly).length;
  return (
    <div className="min-w-0 space-y-3">
      <p className="text-sm text-ds-muted">
        {manifest.tools.length} tools available: {readOnly} read-only,{" "}
        {manifest.tools.length - readOnly} that change settings and need your approval.
      </p>
      <TechnicalDetails>
        <p className="text-xs">
          Server: <Mono>{`${manifest.server.name} ${manifest.server.version}`}</Mono>
        </p>
        <ul className="min-w-0 space-y-1 text-xs">
          {Object.entries(manifest.endpoints).map(([name, path]) => (
            <li key={name}>
              {name}: <Mono>{path}</Mono>
            </li>
          ))}
        </ul>
        <ul className="min-w-0 space-y-1 text-xs">
          {manifest.tools.map((tool) => (
            <li key={tool.name} className="min-w-0">
              <Mono>{tool.name}</Mono>
              <span className="text-ds-muted">
                {" "}
                {tool.readOnly ? "read-only" : tool.approvalRequired ? "needs approval" : "writes"}
                {tool.personOnly ? ", people only" : ""}. {tool.description}
              </span>
            </li>
          ))}
        </ul>
      </TechnicalDetails>
    </div>
  );
}

function McpCard() {
  const { client } = useStudio();
  const resource = useResource("getMcpManifest", () => client.getMcpManifest());
  return (
    <SectionCard
      title="MCP server"
      description="Let approved AI assistants read your reviews data. Changes always need your approval."
    >
      <ResourceView resource={resource} label="MCP details">
        {(manifest) => <McpDetails manifest={manifest} />}
      </ResourceView>
    </SectionCard>
  );
}

export function IntegrationsPanel() {
  return (
    <>
      <KlaviyoCard />
      <HelpdeskCard />
      <LoyaltyCard />
      <IntegrationDeliveriesCard />
      <WebhooksCard />
      <FlowCard />
      <FlowRunsCard />
      <McpCard />
    </>
  );
}
