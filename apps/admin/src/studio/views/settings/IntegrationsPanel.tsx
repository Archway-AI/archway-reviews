import { TriangleAlert } from "lucide-react";
import { OneTimeDialog } from "../OneTimeDialog.tsx";
import { Card, Checkbox, EmptyState } from "@archwayai/ui";
import { ConfirmAction } from "../ConfirmAction.tsx";
import { DraftGuard, useLeaveDraft } from "../../DraftGuard.tsx";
import { DataTable, SidePanel, Tabs, TabsList, TabsTrigger } from "@archwayai/ui";
import { SelectField } from "@archwayai/ui";
import { Badge, Button, Switch } from "@archwayai/ui";
import { useEffect, useId, useRef, useState } from "react";
import { ReviewsAdminApiError } from "../../../client.ts";
import type {
  AdminFlowActionRun,
  AdminFlowDelivery,
  AdminFlowDeliveryStatus,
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
  HELPDESK_KINDS,
  HELPDESK_TRIGGERS,
  INTEGRATION_CREDENTIAL_LABELS,
  INTEGRATION_KINDS,
  LOW_RATING_MAX,
  LOYALTY_PROVIDERS,
  MAX_INTEGRATION_CREDENTIAL_LENGTH,
  NATIVE_API_LOYALTY_PROVIDERS,
  validateIntegrationSettings,
  type ArchwayHelpdeskSettings,
  type FlowActionHandle,
  type HelpdeskKind,
  type IntegrationAction,
  type IntegrationDeliveryStatus,
  type IntegrationKind,
} from "../../../integrations.ts";
import {
  describeError,
  useAction,
  useLeadOnly,
  useLinkHandler,
  useResource,
  useStudio,
} from "../../runtime.tsx";
import { studioItemHref } from "../../routes.ts";
import {
  Field,
  inputClass,
  Mono,
  ResourceView,
  SectionCard,
  TechnicalDetails,
  useStoreTime,
} from "../../ui.tsx";

import { LeadOnlyNotice } from "../LeadOnlyNotice.tsx";
import { WEBHOOK_TOPICS, TOPIC_LABELS } from "../webhook-topics.ts";
export { WEBHOOK_TOPICS };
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
    <OneTimeDialog
      title="New event address"
      value={props.secret}
      copyLabel="Copy signing key"
      onDismiss={props.onDismiss}
      description="Copy the signing key before closing this view. It won't be shown again. If you lose it, revoke the address and make a new one."
    >
      <section
        data-webhook-secret=""
        className="space-y-2 rounded-ds-md border border-ds-line p-3 text-sm"
      >
        <h3>For developers</h3>
        <p>Signing key</p>
        <code className="block select-all break-all rounded-ds-sm border border-ds-line p-2">
          {props.secret}
        </code>
        <p className="text-xs text-ds-muted [overflow-wrap:anywhere]">
          Use it to check that events sent to {props.url} came from Reviews.
        </p>
      </section>
    </OneTimeDialog>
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
      errorShownInline: () => true,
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
        label="Address"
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
        <legend className="sr-only">Events to send</legend>
        <div className="grid min-w-0 gap-3">
          {WEBHOOK_TOPICS.map((topic) => (
            <label key={topic} className="flex min-w-0 items-start gap-2 text-sm">
              <Checkbox
                className="mt-0.5"
                checked={topics.includes(topic)}
                onCheckedChange={(checked) =>
                  setTopics(
                    checked === true ? [...topics, topic] : topics.filter((t) => t !== topic),
                  )
                }
              />
              <span className="min-w-0 text-ds-foreground">{TOPIC_LABELS[topic]}</span>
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
      {create.error != null ? (
        <p role="alert" className="text-[13px] text-ds-danger">
          {describeError(create.error).title}. {describeError(create.error).description}
        </p>
      ) : null}
      <Button type="submit" variant="primary" size="sm" disabled={create.disabled}>
        {create.pending ? "Adding…" : "Add address"}
      </Button>
    </form>
  );
}

function EndpointRow(props: { readonly endpoint: AdminOutboundWebhookEndpoint }) {
  const { client } = useStudio();
  const remove = useAction(() => client.deleteOutboundWebhook(props.endpoint.id), {
    success: "Webhook endpoint removed",
  });
  const { endpoint } = props;
  return (
    <tr className="border-t border-ds-line">
      <td>
        <details>
          <summary className="cursor-pointer break-all text-sm">{endpoint.url}</summary>
          <ul className="text-sm">
            {endpoint.topics.map((topic) => (
              <li key={topic}>{TOPIC_LABELS[topic as keyof typeof TOPIC_LABELS] ?? topic}</li>
            ))}
          </ul>
        </details>
        {!endpoint.enabled ? <Badge tone="idle">Paused</Badge> : null}
      </td>
      <td className="px-3 text-center">{endpoint.topics.length}</td>{" "}
      <td>
        <ConfirmAction
          label="Remove"
          triggerVariant="ghost"
          title="Remove this address?"
          confirmVariant="primary"
          confirmLabel="Remove address"
          description={`Future events stop for this address. Past deliveries stay in the list. ${endpoint.url}`}
          disabled={remove.disabled}
          onConfirm={() => void remove.run()}
        />
        {remove.error ? (
          <p role="alert" className="text-sm text-ds-danger">
            {describeError(remove.error).title}. {describeError(remove.error).description}
          </p>
        ) : null}
      </td>
    </tr>
  );
}

const DELIVERY_TONE = { delivered: "ok", pending: "warn", dead_letter: "err" } as const;
const DELIVERY_LABEL = {
  delivered: "Delivered",
  pending: "Trying again",
  dead_letter: "Failed",
} as const;

const logTableClass =
  "w-full text-left text-sm max-sm:block max-sm:[&_thead]:sr-only max-sm:[&_tbody]:block max-sm:[&_tbody_tr]:grid max-sm:[&_tbody_tr]:grid-cols-[minmax(0,1fr)_auto] max-sm:[&_tbody_tr]:py-2 max-sm:[&_td:nth-child(n+3)]:col-span-2 max-sm:[&_td]:py-0.5";

export function DeliveryLog(props: {
  readonly deliveries: readonly AdminOutboundWebhookDelivery[];
}) {
  const formatTime = useStoreTime(true);
  if (props.deliveries.length === 0)
    return (
      <EmptyState title="No deliveries yet." description="Events appear here once they are sent." />
    );
  return (
    <div className="min-w-0 overflow-x-auto">
      <table className={logTableClass}>
        <thead>
          <tr className="text-xs text-ds-dim">
            <th scope="col" className="h-9 pr-3 font-normal">
              Recent deliveries
            </th>
            <th scope="col" className="h-9 pr-3 font-normal">
              Status
            </th>
            <th scope="col" className="h-9 pr-3 font-normal">
              Tries
            </th>
            <th scope="col" className="h-9 pr-3 font-normal">
              Response
            </th>
            <th scope="col" className="h-9 font-normal">
              Sent
            </th>
          </tr>
        </thead>
        <tbody className="tabular-nums">
          {props.deliveries.map((delivery) => (
            <tr key={delivery.id} className="border-t border-ds-line align-top">
              <td className="py-1.5 pr-3">{TOPIC_LABELS[delivery.topic] ?? delivery.topic}</td>
              <td className="py-1.5 pr-3 whitespace-nowrap">
                <Badge className="whitespace-nowrap" tone={DELIVERY_TONE[delivery.status]}>
                  {DELIVERY_LABEL[delivery.status]}
                </Badge>
              </td>
              <td className="py-1.5 pr-3">
                <span aria-hidden="true" className="text-ds-muted sm:hidden">
                  Attempts{" "}
                </span>
                {delivery.attempts}
              </td>
              <td className="py-1.5 pr-3 [overflow-wrap:anywhere]">
                <span aria-hidden="true" className="text-ds-muted sm:hidden">
                  Response{" "}
                </span>
                {delivery.lastStatusCode ?? "-"}{" "}
                {delivery.lastError ? <ServiceDetail reason={delivery.lastError} /> : null}
              </td>
              <td className="py-1.5">
                <span aria-hidden="true" className="text-ds-muted sm:hidden">
                  Sent{" "}
                </span>
                {formatTime(delivery.deliveredAt ?? delivery.createdAt)}
              </td>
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
    <div className="grid min-w-0 gap-4 items-start lg:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]">
      {" "}
      <SectionCard title="Add an address" description="We send signed events to it">
        <AddEndpointForm onCreated={(url, secret) => setRevealed({ url, secret })} />
      </SectionCard>
      <div className="min-w-0 space-y-4">
        <SectionCard title="Event identifiers">
          <dl className="space-y-2 text-xs">
            {WEBHOOK_TOPICS.map((topic) => (
              <div key={topic} className="flex flex-wrap justify-between gap-x-2">
                <dt className="text-[13px] text-ds-muted">{TOPIC_LABELS[topic]}</dt>
                <dd className="font-mono break-all">{topic}</dd>
              </div>
            ))}
          </dl>
        </SectionCard>
        <Card className="min-w-0 px-4">
          <h2 className="sr-only">Addresses</h2>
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
                <EmptyState
                  title="No addresses yet."
                  description="Add one to start receiving events."
                />
              ) : (
                <table className="w-full text-left text-sm">
                  <thead className="h-9 text-xs text-ds-dim [&_th]:font-normal">
                    <tr>
                      <th>Address</th>
                      <th className="text-center whitespace-nowrap">Events</th>
                      <th />
                    </tr>
                  </thead>
                  <tbody>
                    {list.map((endpoint) => (
                      <EndpointRow key={endpoint.id} endpoint={endpoint} />
                    ))}
                  </tbody>
                </table>
              )
            }
          </ResourceView>
        </Card>
        <Card className="min-w-0 px-4">
          <h2 className="pt-3 text-sm font-medium sm:sr-only">Recent deliveries</h2>
          <ResourceView resource={deliveries} label="deliveries">
            {(list) => <DeliveryLog deliveries={list} />}
          </ResourceView>
          <p className="py-3 text-[13px] leading-[18px] text-ds-muted">
            The latest 25 attempts to reach your endpoints.
          </p>
        </Card>
      </div>
    </div>
  );
}

/** Source: the Flow action handles in extensions/flow-action-*. Every action keeps the consent and FTC checks of its own service. */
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
    name: "Refresh review summary",
    description: "Rebuilds a product's AI review summary.",
  },
};

function loyaltyErrorMessage(reason: unknown): string | null {
  switch (reason) {
    case "endpoint_missing":
      return "Enter an https:// delivery address for a signed webhook or use native API credentials.";
    case "native_credential_invalid":
      return "Check the native API credentials for your loyalty provider.";
    case "credential_invalid":
      return "Replace the invalid credential and try again.";
    default:
      return null;
  }
}

function loyaltySaveError(error: unknown): string | null {
  if (!(error instanceof ReviewsAdminApiError)) return null;
  const { detail } = error;
  return loyaltyErrorMessage(
    detail && typeof detail === "object" && "reason" in detail ? detail.reason : error.code,
  );
}

function ServiceDetail({ reason, raw = false }: { reason: string; raw?: boolean }) {
  const words = reason.replaceAll("_", " ");
  return (
    <>
      {reason === "review_not_published"
        ? "The review has not been published."
        : (loyaltyErrorMessage(reason) ?? words.charAt(0).toUpperCase() + words.slice(1))}
      {raw ? (
        <TechnicalDetails label="Service details">
          <Mono>{reason}</Mono>
        </TechnicalDetails>
      ) : null}
    </>
  );
}
function FlowCard() {
  return (
    <SectionCard
      title="Shopify Flow"
      description="Use these triggers and actions in Shopify Flow to automate follow-ups. None of the triggers include a star rating or sentiment, so workflows can't favor happy reviewers."
    >
      <div className="grid gap-4 md:grid-cols-2">
        {" "}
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
              <li
                key={handle}
                className="min-w-0 rounded-ds-md border border-ds-line bg-ds-card p-3"
              >
                <p className="text-sm font-medium text-ds-foreground">
                  {FLOW_ACTIONS[handle].name}
                </p>
                <p className="text-sm text-ds-muted">{FLOW_ACTIONS[handle].description}</p>
              </li>
            ))}
          </ul>
        </div>
      </div>{" "}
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
  const formatTime = useStoreTime(true);
  if (props.runs.length === 0)
    return (
      <p className="text-sm text-ds-muted">
        No runs yet. Actions appear here after a Flow workflow calls them.
      </p>
    );
  return (
    <div className="min-w-0 overflow-x-auto">
      <table className={logTableClass}>
        <thead>
          <tr className="text-xs text-ds-muted">
            <th scope="col" className="py-1 pr-3 font-medium">
              Action
            </th>
            <th scope="col" className="py-1 pr-3 font-medium">
              Result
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
                {typeof run.result.reason === "string" ? (
                  <ServiceDetail raw reason={run.result.reason} />
                ) : (
                  "—"
                )}
              </td>
              <td className="py-1.5">
                <span aria-hidden="true" className="text-ds-muted sm:hidden">
                  Ran{" "}
                </span>
                {formatTime(run.createdAt)}
              </td>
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
    <SectionCard title="Recent runs" description="The latest 25 times Shopify Flow ran an action.">
      <ResourceView resource={runs} label="Recent runs">
        {(list) => <FlowRunLog runs={list} />}
      </ResourceView>
    </SectionCard>
  );
}

const FLOW_DELIVERY_BADGE = {
  delivered: { label: "Delivered", tone: "ok" },
  pending: { label: "Pending", tone: "neutral" },
  failed: { label: "Failed", tone: "err" },
  skipped_missing_fields: { label: "Skipped: missing fields", tone: "warn" },
  dead_letter: { label: "Dead letter", tone: "err" },
} as const satisfies Readonly<
  Record<AdminFlowDeliveryStatus, { readonly label: string; readonly tone: string }>
>;

/** A delivery Shopify never took can be sent again. The others are done, waiting or unsendable. */
const FLOW_DELIVERY_REPLAYABLE: ReadonlySet<AdminFlowDeliveryStatus> = new Set([
  "failed",
  "dead_letter",
]);

function ReplayDeliveryButton(props: {
  readonly delivery: AdminFlowDelivery;
  readonly onReplayed: () => void;
}) {
  const { client } = useStudio();
  const { locked } = useLeadOnly();
  const replay = useAction(() => client.replayFlowDelivery(props.delivery.id), {
    success: "Delivery queued to send again",
    onSuccess: props.onReplayed,
  });
  return (
    <Button
      size="sm"
      variant="secondary"
      disabled={locked || replay.disabled}
      aria-label={`Replay ${props.delivery.trigger} delivery`}
      data-flow-delivery-replay={props.delivery.id}
      onClick={() => void replay.run()}
    >
      {replay.pending ? "Replaying…" : "Replay"}
    </Button>
  );
}

export function FlowDeliveryLog(props: {
  readonly deliveries: readonly AdminFlowDelivery[];
  readonly onReplayed: () => void;
}) {
  const formatTime = useStoreTime(true);
  const { locked } = useLeadOnly();
  if (props.deliveries.length === 0)
    return (
      <p className="text-sm text-ds-muted">
        No deliveries yet. Triggers appear here after Archway sends them to Shopify Flow.
      </p>
    );
  const replayable = props.deliveries.some((d) => FLOW_DELIVERY_REPLAYABLE.has(d.status));
  return (
    <div className="min-w-0 space-y-3">
      {replayable && locked ? (
        <LeadOnlyNotice>
          Store lead permission is required to replay a delivery. Ask a store lead, or sign in as
          the store owner.
        </LeadOnlyNotice>
      ) : null}
      <div className="min-w-0 overflow-x-auto">
        <table className={logTableClass}>
          <thead>
            <tr className="text-xs text-ds-muted">
              <th scope="col" className="py-1 pr-3 font-medium">
                Trigger
              </th>
              <th scope="col" className="py-1 pr-3 font-medium">
                Status
              </th>
              <th scope="col" className="py-1 pr-3 font-medium">
                Attempts
              </th>
              <th scope="col" className="py-1 pr-3 font-medium">
                Last error
              </th>
              <th scope="col" className="py-1 pr-3 font-medium">
                Sent
              </th>
              <th scope="col" className="py-1 font-medium">
                <span className="sr-only">Actions</span>
              </th>
            </tr>
          </thead>
          <tbody className="tabular-nums">
            {props.deliveries.map((delivery) => {
              const badge = FLOW_DELIVERY_BADGE[delivery.status];
              return (
                <tr
                  key={delivery.id}
                  data-flow-delivery={delivery.id}
                  className="border-t border-ds-line align-top"
                >
                  <td className="py-1.5 pr-3 [overflow-wrap:anywhere]">
                    <Mono>{delivery.trigger}</Mono>
                  </td>
                  <td className="py-1.5 pr-3 whitespace-nowrap">
                    <Badge
                      className="whitespace-nowrap"
                      tone={badge.tone}
                      data-flow-delivery-status={delivery.status}
                    >
                      {badge.label}
                    </Badge>
                  </td>
                  <td className="py-1.5 pr-3">
                    <span aria-hidden="true" className="text-ds-muted sm:hidden">
                      Attempts{" "}
                    </span>
                    {delivery.attempts}
                  </td>
                  <td className="py-1.5 pr-3 [overflow-wrap:anywhere]">
                    {delivery.lastError ?? "—"}
                  </td>
                  <td className="py-1.5 pr-3">
                    <span aria-hidden="true" className="text-ds-muted sm:hidden">
                      Sent{" "}
                    </span>
                    {formatTime(delivery.deliveredAt ?? delivery.createdAt)}
                  </td>
                  <td className="py-1.5">
                    {FLOW_DELIVERY_REPLAYABLE.has(delivery.status) ? (
                      <ReplayDeliveryButton delivery={delivery} onReplayed={props.onReplayed} />
                    ) : null}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function FlowDeliveriesCard() {
  const { client } = useStudio();
  const deliveries = useResource('listFlowDeliveries:{"limit":25}', () =>
    client.listFlowDeliveries({ limit: 25 }),
  );
  return (
    <SectionCard
      title="Flow trigger deliveries"
      description="The latest 25 triggers Archway sent to Shopify Flow. A store lead can send a failed one again."
    >
      <ResourceView resource={deliveries} label="Flow trigger deliveries">
        {(list) => <FlowDeliveryLog deliveries={list} onReplayed={deliveries.reload} />}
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

/**
 * Targets that only exist inside Archway's own suite. With `archwayIntegrationsEnabled` off they are
 * not offered. A target someone already set up stays, so its delivery can still be turned off.
 */
const ARCHWAY_ONLY_HELPDESK: HelpdeskKind = "archway_helpdesk";
const ARCHWAY_ONLY_LOYALTY = "archway_loyalty";

function useArchwayIntegrations(): boolean {
  return useStudio().session.archwayIntegrationsEnabled;
}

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
    {
      success: `${name} saved`,
      onSuccess: () => setCredential(""),
      errorShownInline: (error) => kind === "loyalty" && loyaltySaveError(error) !== null,
    },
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
  const notice = useRef<HTMLDivElement>(null);
  useEffect(() => {
    notice.current?.scrollIntoView?.({ block: "center" });
  }, [result]);
  return (
    <div
      role="status"
      ref={notice}
      data-integration-test=""
      className="min-w-0 rounded-ds-md border border-ds-line bg-ds-card p-3 text-sm [overflow-wrap:anywhere]"
    >
      {result.shadow ? (
        <p className="text-ds-muted">
          Shadow mode is on, so this check did not send anything to the service.
        </p>
      ) : null}
      <p className="font-medium text-ds-foreground">
        {result.ok ? (
          <span aria-hidden className="mr-2 inline-block size-1.5 rounded-full bg-emerald-700" />
        ) : (
          <TriangleAlert aria-hidden className="mr-2 inline size-4 text-ds-danger" />
        )}
        {result.ok
          ? "Connection test passed."
          : "Connection test failed. Check the saved address and credential."}
        {result.statusCode !== null
          ? ` ${result.shadow ? "Simulated response" : "The service answered"} ${result.statusCode}.`
          : ""}
      </p>
      <p className="text-xs text-ds-muted">The test uses the saved settings.</p>
      {result.error ? <ServiceDetail raw reason={result.error} /> : null}
    </div>
  );
}

function CredentialField(props: {
  readonly kind: IntegrationKind;
  readonly nativeApi?: boolean;
  readonly saved: boolean;
  readonly value: string;
  readonly error: string | null;
  readonly onChange: (value: string) => void;
}) {
  return (
    <div className="min-w-0 space-y-1.5">
      <Field
        label={
          props.kind === "gorgias"
            ? "Key"
            : props.kind === "loyalty"
              ? props.nativeApi
                ? "Native API credential"
                : "Signing key"
              : props.kind === "klaviyo"
                ? "Private API key"
                : props.kind === "zendesk"
                  ? "API token"
                  : "Service token"
        }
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
            placeholder={props.saved ? "Saved" : undefined}
            autoComplete="new-password"
            spellCheck={false}
            className={inputClass}
            value={props.value}
            aria-invalid={props.error !== null}
            onChange={(event) => props.onChange(event.target.value)}
          />
        )}
      </Field>
    </div>
  );
}

function ConnectorFooter(props: {
  readonly connector: AdminIntegrationConnector | undefined;
  readonly actions: ReturnType<typeof useConnectorActions>;
}) {
  const { connector, actions } = props;
  const [disconnecting, setDisconnecting] = useState(false);
  return (
    <>
      {" "}
      {actions.testResult ? <TestResultNotice result={actions.testResult} /> : null}
      <div className="sticky -bottom-5 z-10 mt-auto! space-y-2 border-t border-ds-line bg-ds-card py-3">
        <div className="flex min-w-0 flex-wrap items-center gap-2 [&_button]:shrink-0">
          <Button
            type="submit"
            variant={disconnecting ? "secondary" : "primary"}
            size="sm"
            disabled={actions.save.disabled}
          >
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
          {connector ? (
            <ConfirmAction
              label="Disconnect"
              onOpenChange={setDisconnecting}
              triggerVariant="ghost"
              title={"Disconnect " + actions.name + "?"}
              confirmVariant="primary"
              confirmLabel="Disconnect"
              description="Future events stop. Events already sent stay in the connected service. Its saved key is deleted."
              disabled={actions.remove.disabled}
              onConfirm={() => void actions.remove.run()}
            />
          ) : null}
        </div>
        {connector === undefined ? (
          <p className="text-xs text-ds-muted">Save first, then you can test the connection.</p>
        ) : null}
      </div>
    </>
  );
}

function EnabledSwitch(props: {
  readonly label: string;
  readonly description?: string;
  readonly checked: boolean;
  readonly onChange: (value: boolean) => void;
}) {
  const id = useId();
  return (
    <div className="flex items-center justify-between gap-3 border-b border-ds-line px-3 py-3">
      <label htmlFor={id} className="text-sm font-medium text-ds-foreground">
        {props.label}
        {props.description ? (
          <span className="block text-xs text-ds-muted">{props.description}</span>
        ) : null}
      </label>
      <Switch id={id} checked={props.checked} onCheckedChange={props.onChange} />
    </div>
  );
}

function ConnectorStatusBadge(props: {
  readonly connector: AdminIntegrationConnector | undefined;
}) {
  if (props.connector === undefined) return <Badge tone="idle">Not set up</Badge>;
  return (
    <Badge tone={props.connector.enabled ? "ok" : "neutral"}>
      {props.connector.enabled ? "Connected" : "Off"}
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
      className="flex min-w-0 flex-1 flex-col gap-3"
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        setTouched(true);
        if (needsKey) return;
        if (credentialError(secret) !== null) return;
        void actions.save.run(saveInput(enabled, { syncProfileAttributes: sync }, secret));
      }}
    >
      <EnabledSwitch
        label="Send events to Klaviyo"
        description="Review and question events go to customer profiles without ratings."
        checked={enabled}
        onChange={setEnabled}
      />
      <EnabledSwitch
        label="Sync custom buyer attributes to profiles"
        checked={sync}
        onChange={setSync}
      />
      <SectionCard title="For developers">
        <CredentialField
          kind="klaviyo"
          saved={connector?.credentialSet === true}
          value={credential}
          error={
            secretError ?? (touched && needsKey ? "Paste your Klaviyo private API key." : null)
          }
          onChange={setCredential}
        />
      </SectionCard>
      <DraftGuard
        dirty={
          credential !== "" ||
          enabled !== (connector?.enabled ?? true) ||
          sync !== (saved?.syncProfileAttributes ?? false)
        }
        discard={() => {
          setCredential("");
          setEnabled(connector?.enabled ?? true);
          setSync(saved?.syncProfileAttributes ?? false);
        }}
      />
      <ConnectorFooter connector={connector} actions={actions} />
    </form>
  );
}

function KlaviyoCard({ connectors }: { connectors: ReturnType<typeof useConnectors> }) {
  return (
    <div className="flex min-h-full flex-col gap-3">
      <h2 className="sr-only">Klaviyo profile sync</h2>
      {connectors.status === "ready" ? (
        <div>
          <ConnectorStatusBadge connector={connectorOf(connectors.data, "klaviyo")} />
        </div>
      ) : null}
      <p className="text-sm text-ds-muted">
        Send review and question events to Klaviyo as events on the reviewer&apos;s profile. Events
        never include a star rating, so flows can&apos;t favor happy reviewers.
      </p>{" "}
      <ResourceView resource={connectors} label="Klaviyo settings">
        {(list) => {
          const connector = connectorOf(list, "klaviyo");
          return <KlaviyoForm key={formKey("klaviyo", connector)} connector={connector} />;
        }}
      </ResourceView>
    </div>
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

/** Routing set through the API or config that the form has no field for, kept on save. */
function savedRouting(
  connector: AdminIntegrationConnector | undefined,
): Pick<ArchwayHelpdeskSettings, "triggers" | "lowRatingMax"> {
  if (
    connector?.kind !== "archway_helpdesk" &&
    connector?.kind !== "gorgias" &&
    connector?.kind !== "zendesk"
  )
    return {};
  const { triggers, lowRatingMax } = connector.settings;
  return {
    ...(triggers === undefined ? {} : { triggers }),
    ...(lowRatingMax === undefined ? {} : { lowRatingMax }),
  };
}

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
  const kept = savedRouting(connector);
  const picked = {
    ...kept,
    ...Object.fromEntries(HELPDESK_PICK[kind].map((key) => [key, values[key]])),
  };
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
      className="flex min-w-0 flex-1 flex-col gap-3"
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
        label="Send tickets to your help desk"
        checked={enabled}
        onChange={setEnabled}
      />
      {kind === "archway_helpdesk"
        ? text(
            "endpointUrl",
            "Endpoint URL",
            "https://helpdesk.example.com/tickets",
            "Tickets are sent here as signed HTTPS requests.",
          )
        : null}
      <div
        className={kind === "gorgias" ? "grid min-w-0 gap-3 sm:grid-cols-2" : "grid min-w-0 gap-3"}
      >
        {kind === "gorgias"
          ? text("account", "Subdomain", "acme", "The acme of acme.gorgias.com.")
          : null}
        {kind === "zendesk"
          ? text("subdomain", "Subdomain", "acme", "The acme of acme.zendesk.com.")
          : null}
        {kind === "gorgias" || kind === "zendesk"
          ? text(
              "apiUserEmail",
              kind === "gorgias" ? "Agent email" : "API user email",
              "support@example.com",
            )
          : null}
      </div>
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
      <Field
        label="Make a ticket for"
        {...(values.triggerOn === "low_rating_published"
          ? {}
          : {
              hint:
                values.triggerOn === "all_published"
                  ? "Tickets are created only after a review is published. They never hold, delay or change the review."
                  : "New questions open tickets. Review publication is unaffected.",
            })}
        error={errors.triggerOn ?? null}
      >
        {(id) => (
          <SelectField
            id={id}
            value={values.triggerOn}
            onValueChange={(v) => set("triggerOn", v)}
            options={HELPDESK_TRIGGERS.map((value) => ({
              value,
              label: HELPDESK_TRIGGER_LABELS[value],
            }))}
          />
        )}
      </Field>
      {values.triggerOn === "low_rating_published" ? (
        <p className="text-sm text-ds-muted">
          Tickets are created only after a review is published with{" "}
          {kept.lowRatingMax ?? LOW_RATING_MAX} stars or lower. Publication never waits for the
          ticket. Tickets never hold, delay or change the review.
        </p>
      ) : null}
      <div
        data-helpdesk-reminder=""
        className="min-w-0 text-[13px] leading-[18px] text-ds-muted [overflow-wrap:anywhere]"
      >
        <p>FTC reminder: never delay a review or ask the buyer to change their rating.</p>
        <p>
          FTC 16 CFR 465 reminder: Do not offer incentives to alter or remove reviews. Help the
          customer; the review stays as written.
        </p>
      </div>
      <DraftGuard
        dirty={
          credential !== "" ||
          enabled !== (connector?.enabled ?? true) ||
          JSON.stringify(values) !== JSON.stringify(helpdeskValues(connector))
        }
        discard={() => {
          setCredential("");
          setEnabled(connector?.enabled ?? true);
          setValues(helpdeskValues(connector));
        }}
      />
      <ConnectorFooter connector={connector} actions={actions} />
    </form>
  );
}

function HelpdeskCard({
  connectors,
  initial,
  changeProvider,
}: {
  connectors: ReturnType<typeof useConnectors>;
  initial: HelpdeskKind;
  changeProvider: (kind: HelpdeskKind) => void;
}) {
  const picked = initial;
  const providerId = useId();
  const archway = useArchwayIntegrations();
  return (
    <div className="flex min-h-full flex-col gap-3">
      <h2 className="sr-only">Helpdesk routing</h2>
      {connectors.status === "ready" ? (
        <div>
          <ConnectorStatusBadge connector={connectorOf(connectors.data, picked)} />
        </div>
      ) : null}
      <ResourceView resource={connectors} label="helpdesk settings">
        {(list) => {
          const kind = picked;
          const connector = connectorOf(list, kind);
          return (
            <div className="flex min-w-0 flex-1 flex-col gap-3">
              <div>
                <div className="min-w-0 space-y-1.5">
                  <label
                    htmlFor={providerId}
                    className="block text-[0.8125rem] font-medium text-ds-foreground"
                  >
                    Help desk
                  </label>
                  <SelectField
                    id={providerId}
                    value={kind}
                    onValueChange={(v) => changeProvider(v as HelpdeskKind)}
                    options={HELPDESK_KINDS.filter(
                      (value) =>
                        archway || value !== ARCHWAY_ONLY_HELPDESK || connectorOf(list, value),
                    ).map((value) => ({
                      value,
                      label:
                        HELPDESK_PROVIDER_LABELS[value] +
                        (connectorOf(list, value) ? " (set up)" : ""),
                    }))}
                  />
                </div>
              </div>
              <HelpdeskForm key={formKey(kind, connector)} kind={kind} connector={connector} />
            </div>
          );
        }}
      </ResourceView>
    </div>
  );
}

// Browser-safe mirror of parseNativeCredential in src/service/loyalty-incentives.ts.
const NATIVE_CREDENTIAL_PREFIX = "archway-native:v1:";
const NATIVE_CREDENTIAL_EXAMPLES = {
  smile: { apiKey: "YOUR_API_KEY" },
  loyaltylion: { token: "YOUR_TOKEN", secret: "YOUR_SECRET" },
};

function validNativeCredential(secret: string, example: object): boolean {
  if (!secret.startsWith(NATIVE_CREDENTIAL_PREFIX)) return false;
  let fields: unknown;
  try {
    fields = JSON.parse(secret.slice(NATIVE_CREDENTIAL_PREFIX.length));
  } catch {
    return false;
  }
  if (!fields || typeof fields !== "object" || Array.isArray(fields)) return false;
  return (
    Object.keys(example).every((key) => Object.hasOwn(fields, key)) &&
    Object.values(fields).every(
      (value) => typeof value === "string" && /^[\x21-\x7e]{1,512}$/.test(value),
    )
  );
}

function LoyaltyForm(props: { readonly connector: AdminIntegrationConnector | undefined }) {
  const { connector } = props;
  const actions = useConnectorActions("loyalty");
  const archway = useArchwayIntegrations();
  const saved = connector?.kind === "loyalty" ? connector.settings : null;
  const [enabled, setEnabled] = useState(connector?.enabled ?? true);
  const [provider, setProvider] = useState<string>(saved?.provider ?? "loyaltylion");
  const [endpointUrl, setEndpointUrl] = useState(saved?.endpointUrl ?? "");
  const { credential, setCredential } = actions;
  const [touched, setTouched] = useState(false);
  const secret = credential.trim();
  const checked = validateIntegrationSettings("loyalty", { provider, endpointUrl });
  const errors = touched && !checked.ok ? checked.errors : {};
  const nativeProvider = NATIVE_API_LOYALTY_PROVIDERS.find((value) => value === provider);
  const example =
    nativeProvider && !endpointUrl ? NATIVE_CREDENTIAL_EXAMPLES[nativeProvider] : null;
  const savedNativeProvider = saved?.endpointUrl === null ? saved.provider : undefined;
  const canReuse =
    connector?.credentialSet === true && savedNativeProvider === (example ? provider : undefined);
  const nativeFormat = NATIVE_CREDENTIAL_PREFIX + JSON.stringify(example);
  const saveError = loyaltySaveError(actions.save.error);
  function validateCredential(): string | null {
    if (!secret && canReuse) return null;
    if (example && !validNativeCredential(secret, example)) {
      return `With Delivery address empty, enter native API credentials in the format ${nativeFormat} or add an https:// delivery address for a signed webhook.`;
    }
    if (!secret) return "Paste your loyalty webhook signing secret.";
    if (!example && secret.startsWith(NATIVE_CREDENTIAL_PREFIX)) {
      return "Use a signing key for a signed webhook. Native API credentials require an empty Delivery address.";
    }
    return credentialError(secret);
  }
  const secretError = touched ? validateCredential() : null;
  return (
    <form
      className="flex min-w-0 flex-1 flex-col gap-3"
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        setTouched(true);
        if (!checked.ok || validateCredential() !== null) return;
        void actions.save.run(saveInput(enabled, checked.settings, secret));
      }}
    >
      <EnabledSwitch label="Award loyalty points" checked={enabled} onChange={setEnabled} />
      <Field label="Provider" error={errors.provider ?? null}>
        {(id) => (
          <SelectField
            id={id}
            value={provider}
            onValueChange={setProvider}
            options={LOYALTY_PROVIDERS.filter(
              (value) => archway || value !== ARCHWAY_ONLY_LOYALTY || value === saved?.provider,
            ).map((value) => ({
              value,
              label: LOYALTY_PROVIDER_LABELS[value],
            }))}
          />
        )}
      </Field>
      <Field
        label="Delivery address"
        hint={
          nativeProvider
            ? `Signed webhook delivery requires an https:// address and a signing key. Leave this address empty to use the native ${LOYALTY_PROVIDER_LABELS[nativeProvider]} API.`
            : "Signed webhook delivery requires an https:// address and a signing key."
        }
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
      <SectionCard title="For developers">
        {example ? (
          <p className="text-sm text-ds-muted [overflow-wrap:anywhere]">
            Replace the placeholders with your provider credentials. <Mono>{nativeFormat}</Mono>
          </p>
        ) : null}
        <CredentialField
          kind="loyalty"
          nativeApi={example !== null}
          saved={canReuse}
          value={credential}
          error={secretError}
          onChange={setCredential}
        />
        {saveError ? (
          <p role="alert" className="text-sm text-ds-danger">
            {saveError}
          </p>
        ) : null}
      </SectionCard>
      <p className="text-[13px] leading-[18px] text-ds-muted">
        Choose Loyalty points under Requests, then Thank-you codes, to offer points.
      </p>
      <DraftGuard
        dirty={
          credential !== "" ||
          enabled !== (connector?.enabled ?? true) ||
          provider !== (saved?.provider ?? "loyaltylion") ||
          endpointUrl !== (saved?.endpointUrl ?? "")
        }
        discard={() => {
          setCredential("");
          setEnabled(connector?.enabled ?? true);
          setProvider(saved?.provider ?? "loyaltylion");
          setEndpointUrl(saved?.endpointUrl ?? "");
        }}
      />
      <ConnectorFooter connector={connector} actions={actions} />
    </form>
  );
}

function LoyaltyCard({ connectors }: { connectors: ReturnType<typeof useConnectors> }) {
  return (
    <div className="flex min-h-full flex-col gap-3">
      <h2 className="sr-only">Loyalty points hook</h2>
      {connectors.status === "ready" ? (
        <div>
          <ConnectorStatusBadge connector={connectorOf(connectors.data, "loyalty")} />
        </div>
      ) : null}
      <p className="text-sm text-ds-muted">
        Give reviewers points in your loyalty program. Every reviewer gets the same points whatever
        the rating, and the review shows the incentive disclosure.
      </p>{" "}
      <ResourceView resource={connectors} label="loyalty settings">
        {(list) => {
          const connector = connectorOf(list, "loyalty");
          return <LoyaltyForm key={formKey("loyalty", connector)} connector={connector} />;
        }}
      </ResourceView>
    </div>
  );
}

const INTEGRATION_DELIVERY_TONE = {
  delivered: "ok",
  pending: "warn",
  skipped: "neutral",
  dead_letter: "err",
} as const satisfies Readonly<Record<IntegrationDeliveryStatus, string>>;
const INTEGRATION_DELIVERY_LABEL = {
  delivered: "Delivered",
  pending: "Trying again",
  skipped: "Skipped",
  dead_letter: "Failed",
} as const satisfies Readonly<Record<IntegrationDeliveryStatus, string>>;
const INTEGRATION_ACTION_LABEL = {
  "klaviyo.event": "Klaviyo event",
  "klaviyo.profile": "Klaviyo profile",
  "helpdesk.ticket": "Helpdesk ticket",
  "loyalty.award": "Loyalty points",
} as const satisfies Readonly<Record<IntegrationAction, string>>;

function deliveryEvent(delivery: AdminIntegrationDelivery) {
  const event = delivery.eventId.replace(/^ticket:/, "").split(":")[0];
  if (event === "review.published") return "Review published";
  if (event === "review.submitted") return "Review submitted";
  if (event === "question.submitted") return "Question submitted";
  return INTEGRATION_ACTION_LABEL[delivery.action];
}

export function IntegrationDeliveryLog(props: {
  readonly deliveries: readonly AdminIntegrationDelivery[];
}) {
  const formatTime = useStoreTime(true);
  const { session, navigate } = useStudio();
  const onLinkClick = useLinkHandler(navigate);
  const basePath = (session.basePath ?? "").replace(/\/+$/, "");
  const search = globalThis.location?.search ?? "";
  /** One link to a review or question. A plain click navigates in the page. */
  const itemLink = (kind: "review" | "question", id: string, label: string) => (
    <a
      className="underline"
      href={studioItemHref({ kind, id }, { basePath, search })}
      onClick={onLinkClick("reviews", {
        tab: kind === "review" ? "published" : "qa",
        target: kind === "review" ? { kind, id, query: "" } : { kind, id },
      })}
    >
      {label}
    </a>
  );
  if (props.deliveries.length === 0)
    return (
      <p className="text-sm text-ds-muted">
        No deliveries yet. They appear here once a connector sends something.
      </p>
    );
  return (
    <div className="min-w-0 overflow-x-auto">
      <table className={logTableClass}>
        <thead>
          <tr className="text-xs text-ds-muted">
            {["When", "Provider", "Event", "State", "Tries"].map((label) => (
              <th scope="col" className="py-1 pr-3 font-medium" key={label}>
                {label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody className="tabular-nums">
          {props.deliveries.map((delivery) => (
            <tr key={delivery.id} className="border-t border-ds-line align-top">
              <td className="py-1.5">
                <span aria-hidden="true" className="text-ds-muted sm:hidden">
                  When{" "}
                </span>
                {formatTime(delivery.deliveredAt ?? delivery.createdAt)}
              </td>
              <td className="py-1.5 pr-3">{CONNECTOR_NAMES[delivery.connectorKind]}</td>
              <td className="py-1.5 pr-3">
                <span className="block text-sm font-medium">
                  {deliveryEvent(delivery)}
                  {delivery.reviewId ? (
                    <>
                      {" · "}
                      {itemLink("review", delivery.reviewId, "Open review")}
                    </>
                  ) : null}
                  {delivery.questionId ? (
                    <>
                      {" · "}
                      {itemLink("question", delivery.questionId, "Open question")}
                    </>
                  ) : null}
                </span>
                {delivery.lastStatusCode !== null || delivery.lastError ? (
                  <div className="text-[0.8125rem] leading-[1.125rem] text-ds-muted">
                    Response {delivery.lastStatusCode ?? "Not known"}{" "}
                    {delivery.lastError ? <ServiceDetail reason={delivery.lastError} /> : null}
                  </div>
                ) : null}
              </td>
              <td className="py-1.5 pr-3 whitespace-nowrap">
                <Badge
                  className="whitespace-nowrap"
                  tone={INTEGRATION_DELIVERY_TONE[delivery.status]}
                >
                  {INTEGRATION_DELIVERY_LABEL[delivery.status]}
                </Badge>
              </td>
              <td className="py-1.5 pr-3">
                <span aria-hidden="true" className="text-ds-muted sm:hidden">
                  Tries{" "}
                </span>
                {delivery.attempts}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

const DELIVERY_LIMIT = 200;
const DELIVERY_PAGE_SIZE = 25;

function useDeliveries(kind: IntegrationKind | "") {
  const { client } = useStudio();
  const options = { limit: DELIVERY_LIMIT, ...(kind ? { kind } : {}) };
  return useResource(`listIntegrationDeliveries:${JSON.stringify(options)}`, () =>
    client.listIntegrationDeliveries(options),
  );
}
type DeliveryFilter = IntegrationDeliveryStatus | "all" | "issues";

function IntegrationDeliveriesCard({
  deliveries,
  status,
  setStatus,
  kind,
  setKind,
}: {
  deliveries: ReturnType<typeof useDeliveries>;
  status: DeliveryFilter;
  setStatus: (status: DeliveryFilter) => void;
  kind: IntegrationKind | "";
  setKind: (value: IntegrationKind | "") => void;
}) {
  const filterId = useId();
  const statusId = useId();
  const archway = useArchwayIntegrations();

  const [limit, setLimit] = useState(DELIVERY_PAGE_SIZE);
  return (
    <SectionCard
      title="Recent connector deliveries"
      actions={
        <div className="flex flex-wrap gap-2">
          <div className="min-w-0 space-y-1.5">
            <label htmlFor={filterId} className="sr-only">
              Provider
            </label>
            <SelectField
              className="w-40 max-w-full"
              id={filterId}
              value={kind || "all"}
              onValueChange={(v) => {
                setKind(v === "all" ? "" : (v as IntegrationKind));
                setLimit(DELIVERY_PAGE_SIZE);
              }}
              options={[
                { value: "all", label: "All providers" },
                ...INTEGRATION_KINDS.filter(
                  (value) => archway || value !== ARCHWAY_ONLY_HELPDESK || value === kind,
                ).map((value) => ({ value, label: CONNECTOR_NAMES[value] })),
              ]}
            />
          </div>
          <div>
            <label htmlFor={statusId} className="sr-only">
              Status
            </label>
            <SelectField
              className="w-48 max-w-full"
              id={statusId}
              value={status}
              onValueChange={(value) => {
                setStatus(value as typeof status);
                setLimit(DELIVERY_PAGE_SIZE);
              }}
              options={[
                { value: "all", label: "All statuses" },
                {
                  value: "issues",
                  label: `${INTEGRATION_DELIVERY_LABEL.dead_letter} or ${INTEGRATION_DELIVERY_LABEL.pending}`,
                },
                ...Object.entries(INTEGRATION_DELIVERY_LABEL).map(([value, label]) => ({
                  value,
                  label,
                })),
              ]}
            />
          </div>
        </div>
      }
    >
      {" "}
      <ResourceView resource={deliveries} label="connector deliveries">
        {(list) => {
          const rows = list.filter(
            (row) =>
              status === "all" ||
              (status === "issues"
                ? row.status === "dead_letter" || row.status === "pending"
                : row.status === status),
          );
          if (!rows.length && list.length)
            return <p className="text-sm text-ds-muted">No deliveries match this status.</p>;
          return (
            <>
              <IntegrationDeliveryLog deliveries={rows.slice(0, limit)} />
              {rows.length > limit ? (
                <Button
                  size="sm"
                  variant="secondary"
                  onClick={() => setLimit((n) => n + DELIVERY_PAGE_SIZE)}
                >
                  Show more
                </Button>
              ) : null}
            </>
          );
        }}
      </ResourceView>
      <SectionCard title="For developers">
        Delivery detail is redacted. This log reports the latest {DELIVERY_LIMIT} provider delivery
        attempts.
      </SectionCard>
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
      <TechnicalDetails label="Server details">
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
      </TechnicalDetails>
      <table className="w-full table-fixed text-left text-sm [overflow-wrap:anywhere]">
        <thead>
          <tr>
            <th>Tool</th>
            <th>Access</th>
            <th>What it can do</th>
          </tr>
        </thead>
        <tbody>
          {manifest.tools.map((tool) => (
            <tr className="border-t border-ds-line" key={tool.name}>
              <td className="py-2">{tool.name}</td>
              <td>
                {tool.readOnly
                  ? "Read only"
                  : tool.approvalRequired
                    ? "Approval required"
                    : "Writes"}
                {tool.personOnly ? ", people only" : ""}
              </td>
              <td>{tool.description}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function McpCard() {
  const { client } = useStudio();
  const resource = useResource("getMcpManifest", () => client.getMcpManifest());
  return (
    <SectionCard
      title="For developers"
      description="Let approved AI assistants read your reviews data. Changes always need your approval."
    >
      <ResourceView resource={resource} label="MCP details">
        {(manifest) => <McpDetails manifest={manifest} />}
      </ResourceView>
    </SectionCard>
  );
}

export function IntegrationsPanel() {
  const connectors = useConnectors();
  const archway = useArchwayIntegrations();
  const leave = useLeaveDraft();
  const [tab, setTab] = useState("apps");
  const [status, setStatus] = useState<DeliveryFilter>("all");
  const [filterKind, setKind] = useState<IntegrationKind | "">("");
  const deliveries = useDeliveries(filterKind);
  const [picked, pick] = useState<IntegrationKind | null>(null);
  const log = useRef<HTMLDetailsElement>(null);
  return (
    <>
      <Tabs
        value={tab}
        onValueChange={(value) => {
          leave(() => {
            setStatus("all");
            setTab(value);
            pick(null);
          });
        }}
      >
        <TabsList variant="page" aria-label="Services">
          <TabsTrigger value="apps">Apps</TabsTrigger>
          <TabsTrigger value="systems">Your own systems</TabsTrigger>
          <TabsTrigger value="flow">Shopify Flow</TabsTrigger>
          <TabsTrigger value="tools">For developers</TabsTrigger>
        </TabsList>
      </Tabs>
      <div hidden={tab !== "apps"} className="min-w-0 space-y-4">
        {tab === "apps" && deliveries.status === "ready" ? (
          <ResourceView resource={deliveries} label="connector deliveries">
            {(rows) => {
              const failed = rows.filter((d) => d.status === "dead_letter");
              const retrying = rows.filter((d) => d.status === "pending");
              const services = (items: typeof rows) =>
                [...new Set(items.map((d) => CONNECTOR_NAMES[d.connectorKind]))].join(", ");
              return failed.length || retrying.length ? (
                <div
                  role="alert"
                  className="flex flex-wrap items-center justify-between gap-2 rounded-ds-md border border-ds-line p-3 text-sm"
                >
                  <div>
                    <p className="flex items-center gap-2 font-medium">
                      <TriangleAlert className="size-4 shrink-0 text-ds-warning" aria-hidden />
                      {[
                        failed.length
                          ? failed.length +
                            (failed.length === 1 ? " delivery failed." : " deliveries failed.")
                          : "",
                        retrying.length ? retrying.length + " will try again." : "",
                      ]
                        .filter(Boolean)
                        .join(" ")}
                    </p>
                    <div className="flex flex-wrap gap-x-2 text-[13px] text-ds-muted">
                      <p>Latest {DELIVERY_LIMIT} attempts</p>
                      {failed.length ? <p>Failed deliveries · {services(failed)}</p> : null}
                      {retrying.length ? <p>Trying again · {services(retrying)}</p> : null}
                    </div>
                  </div>
                  <Button
                    size="sm"
                    variant="secondary"
                    onClick={() =>
                      leave(() => {
                        pick(null);
                        setKind("");
                        setStatus("issues");
                        if (log.current) {
                          log.current.open = true;
                          log.current.focus();
                        }
                      })
                    }
                  >
                    {failed.length ? "View failed deliveries" : "View deliveries"}
                  </Button>
                </div>
              ) : null;
            }}
          </ResourceView>
        ) : null}
        <ResourceView resource={connectors} label="services">
          {(list) => (
            <DataTable
              label="Apps"
              rows={(
                ["klaviyo", "gorgias", "zendesk", "archway_helpdesk", "loyalty", "flow"] as const
              ).filter(
                (kind) =>
                  archway ||
                  kind !== ARCHWAY_ONLY_HELPDESK ||
                  connectorOf(list, ARCHWAY_ONLY_HELPDESK),
              )}
              rowId={(kind) => kind}
              {...(picked ? { currentId: picked } : {})}
              columns={[
                {
                  id: "service",
                  label: "Service",
                  phone: "primary",
                  cell: (kind) => (
                    <span className="font-medium">
                      {kind === "flow" ? "Shopify Flow" : CONNECTOR_NAMES[kind]}
                    </span>
                  ),
                },
                {
                  id: "purpose",
                  width: "39%",
                  label: "What it does",
                  phone: "secondary",
                  cell: (kind) =>
                    kind === "flow"
                      ? "Start workflows"
                      : kind === "klaviyo"
                        ? "Review events on profiles"
                        : kind === "loyalty"
                          ? "Points for a review"
                          : "Tickets for new reviews or questions",
                },
                {
                  id: "state",
                  label: "Status",
                  phone: "state",
                  cell: (kind) =>
                    kind === "flow" ? (
                      <span className="text-[0.8125rem] leading-[1.125rem] text-ds-muted">
                        Shopify only
                      </span>
                    ) : (
                      <ConnectorStatusBadge connector={connectorOf(list, kind)} />
                    ),
                },
                {
                  id: "action",
                  label: "",
                  phone: "value",
                  cell: (kind) => (
                    <Button
                      variant="secondary"
                      size="sm"
                      onClick={() =>
                        leave(() => {
                          if (kind === "flow") {
                            pick(null);
                            setTab("flow");
                          } else pick(kind);
                        })
                      }
                    >
                      {kind === "flow" ? "View" : connectorOf(list, kind) ? "Manage" : "Set up"}
                    </Button>
                  ),
                },
              ]}
            />
          )}
        </ResourceView>
        {tab === "apps" && deliveries.status === "error" ? (
          <div
            role={connectors.status === "error" ? "status" : "alert"}
            className="flex flex-wrap items-center gap-2 text-sm"
          >
            <span>
              {deliveries.error instanceof ReviewsAdminApiError && deliveries.error.status === 403
                ? "You do not have access to connector deliveries. Ask a store admin to check your access."
                : "Delivery status unavailable. " + describeError(deliveries.error).title}
            </span>
            <Button size="sm" variant="secondary" onClick={deliveries.reload}>
              Try again
            </Button>
          </div>
        ) : null}
        {deliveries.status !== "error" ? (
          <details ref={log} tabIndex={-1} open>
            <summary className="cursor-pointer text-sm text-ds-muted">Delivery history</summary>
            <IntegrationDeliveriesCard
              status={status}
              setStatus={setStatus}
              deliveries={deliveries}
              kind={filterKind}
              setKind={setKind}
            />
          </details>
        ) : null}
        {picked ? (
          <SidePanel
            recordKey={picked}
            title={CONNECTOR_NAMES[picked]}
            onClose={() => leave(() => pick(null))}
          >
            {picked === "klaviyo" ? (
              <KlaviyoCard connectors={connectors} />
            ) : picked === "loyalty" ? (
              <LoyaltyCard connectors={connectors} />
            ) : (
              <HelpdeskCard
                key={picked}
                initial={picked}
                changeProvider={(next) => leave(() => pick(next))}
                connectors={connectors}
              />
            )}
          </SidePanel>
        ) : null}
      </div>
      <div hidden={tab !== "flow"} className="min-w-0 space-y-4">
        <FlowCard />
        <FlowRunsCard />
        <FlowDeliveriesCard />
        <SectionCard title="For developers">
          <p className="text-sm">A duplicate run returns the prior result.</p>
        </SectionCard>
      </div>
      <div hidden={tab !== "systems"} className="min-w-0 space-y-4">
        <WebhooksCard />
      </div>
      <div hidden={tab !== "tools"} className="space-y-4">
        <McpCard />
      </div>
    </>
  );
}
