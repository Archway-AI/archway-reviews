import { Badge, Button, Switch } from "@archwayai/ui";
import { useState } from "react";
import type {
  AdminMcpManifest,
  AdminOutboundWebhookDelivery,
  AdminOutboundWebhookEndpoint,
} from "../../../client.ts";
import { useAction, useResource, useStudio } from "../../runtime.tsx";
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

const DELIVERY_TONE = { delivered: "ok", pending: "warn", dead_letter: "err" } as const;
const DELIVERY_LABEL = {
  delivered: "Delivered",
  pending: "Retrying",
  dead_letter: "Failed",
} as const;

export function DeliveryLog(props: {
  readonly deliveries: readonly AdminOutboundWebhookDelivery[];
}) {
  const formatTime = useStoreTime();
  if (props.deliveries.length === 0)
    return (
      <p className="text-sm text-ds-muted">
        No deliveries yet. Events appear here once they are sent.
      </p>
    );
  return (
    <div className="min-w-0 overflow-x-auto">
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
              <td className="py-1.5 pr-3">{delivery.attempts}</td>
              <td className="py-1.5 pr-3 [overflow-wrap:anywhere]">
                {delivery.lastStatusCode ?? "-"}
                {delivery.lastError ? (
                  <span className="block text-xs text-ds-muted">{delivery.lastError}</span>
                ) : null}
              </td>
              <td className="py-1.5">{formatTime(delivery.deliveredAt ?? delivery.createdAt)}</td>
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
        description="The latest 25 attempts to reach your endpoints."
      >
        <ResourceView resource={deliveries} label="deliveries">
          {(list) => <DeliveryLog deliveries={list} />}
        </ResourceView>
      </SectionCard>
    </>
  );
}

function FlowCard() {
  return (
    <SectionCard
      title="Shopify Flow"
      description="Use these triggers in Shopify Flow to automate follow-ups. None of them include a star rating or sentiment, so workflows can't favor happy reviewers."
    >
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
      <WebhooksCard />
      <FlowCard />
      <McpCard />
    </>
  );
}
