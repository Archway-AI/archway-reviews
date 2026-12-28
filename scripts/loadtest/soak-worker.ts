import { randomUUID } from "node:crypto";
import { parentPort, workerData } from "node:worker_threads";
import { mintCollectionLinkToken } from "../../src/domain/collection-link.ts";
import { parseRuntimeConfig } from "../../src/runtime/config.ts";
import { CHECKOUT_SLOT, SHARED_TARGET_PRODUCT, type SeededTenant } from "./seed.ts";
import {
  adminCall,
  commerceRenderCall,
  createHttpClient,
  mulberry32,
  required,
  shopifyRenderCall,
  sleep,
  type HttpCall,
} from "./support.ts";

export interface SoakWorkerInput {
  readonly workerIndex: number;
  readonly workerCount: number;
  readonly clients: number;
  readonly port: number;
  readonly env: Readonly<Record<string, string>>;
  readonly adminHmac: string;
  readonly shopifyClientId: string;
  readonly shopifyClientSecret: string;
  readonly commerceClientId: string;
  readonly commerceClientSecret: string;
  readonly tenants: readonly SeededTenant[];
  readonly warmCarts: Readonly<Record<string, readonly string[]>>;
  readonly startAtEpochMs: number;
  readonly durationMs: number;
  readonly seed: number;
}

export interface SoakWorkerOutput {
  readonly groups: readonly string[];
  readonly count: number;
  readonly group: Uint8Array;
  readonly status: Uint16Array;
  readonly ms: Float32Array;
  readonly at: Float32Array;
  readonly networkErrors: Readonly<Record<string, number>>;
  readonly unexpected: readonly { group: string; status: number; body: string }[];
}

interface Operation {
  readonly group: string;
  readonly call: HttpCall;
  readonly expected: readonly number[];
}

const input = workerData as SoakWorkerInput;
const random = mulberry32(input.seed);
const keyring = parseRuntimeConfig(input.env).keyring;
const http = createHttpClient(input.port, input.clients);

const pilot = required(input.tenants[0], "pilot tenant");
const partner = required(input.tenants[1], "partner tenant");
const paid = input.tenants.filter((tenant) => tenant.plan !== "starter");
const shopifyCro = paid.filter((tenant) => tenant.host === "shopify" && tenant.index > 0);
const commerceCro = paid.filter((tenant) => tenant.host === "commerce");
const others = input.tenants.slice(1);
const pilotReviewed = [...pilot.hot, ...pilot.fourStar, ...pilot.regular];
const warmCarts = new Map<string, string[]>(
  Object.entries(input.warmCarts).map(([tenantId, carts]) => [tenantId, [...carts]]),
);
const MAX_WARM_CARTS = 2_000;

function pick<T>(items: readonly T[], fallback: T): T {
  return items[Math.floor(random() * items.length)] ?? fallback;
}

let sequence = 0;
const nextSequence = () => (sequence += 1);

function shopperIp(): string {
  const n = nextSequence();
  return `10.${100 + input.workerIndex}.${(n >> 8) & 255}.${n & 255}`;
}

function weighted<T>(entries: readonly (readonly [number, T])[], fallback: T): T {
  const total = entries.reduce((sum, [weight]) => sum + weight, 0);
  let roll = random() * total;
  for (const [weight, value] of entries) {
    roll -= weight;
    if (roll < 0) return value;
  }
  return fallback;
}

function pdpTenant(): SeededTenant {
  return random() < 0.6 ? pilot : pick(others, partner);
}

function productReviews(tenant: SeededTenant, productId: string, query = ""): HttpCall {
  return {
    method: "GET",
    path: `/v1/${tenant.publicKey}/products/${productId}/reviews${query}`,
    headers: { "x-forwarded-for": shopperIp() },
  };
}

function pdpWarm(): Operation {
  const tenant = pdpTenant();
  return {
    group: "pdp.warm",
    call: productReviews(tenant, tenant.hot[0] ?? "p-0001"),
    expected: [200],
  };
}

function pdpCold(): Operation {
  const tenant = pdpTenant();
  const limit = pick([10, 25, 50], 10);
  return {
    group: "pdp.cold",
    call: productReviews(tenant, pick(tenant.regular, "p-0001"), `?limit=${limit}`),
    expected: [200],
  };
}

function pdpSharedGroup(): Operation {
  const route = pick(["group-reviews", "group-rollup"], "group-reviews");
  const ownGroup = random() < 0.4;
  const path = ownGroup
    ? `/v1/public/${pilot.publicKey}/products/${pilot.hot[0] ?? "p-0001"}/${route}`
    : `/v1/public/${partner.publicKey}/products/${SHARED_TARGET_PRODUCT}/${route}`;
  return {
    group: "pdp.shared_group",
    call: { method: "GET", path, headers: { "x-forwarded-for": shopperIp() } },
    expected: [200],
  };
}

function pdpFourStar(): Operation {
  const tenant = pdpTenant();
  return {
    group: "pdp.four_star_only",
    call: productReviews(tenant, pick(tenant.fourStar, "p-0001")),
    expected: [200],
  };
}

function pdpEmpty(): Operation {
  const tenant = pdpTenant();
  return {
    group: "pdp.zero_reviews",
    call: productReviews(tenant, pick(tenant.empty, "p-none")),
    expected: [200],
  };
}

function cartFor(tenant: SeededTenant): { cartToken: string; warm: boolean } {
  let carts = warmCarts.get(tenant.id);
  if (!carts) {
    carts = [];
    warmCarts.set(tenant.id, carts);
  }
  if (carts.length > 0 && random() < 0.8) {
    return { cartToken: pick(carts, "cart"), warm: true };
  }
  const cartToken = `lt-cart-${input.workerIndex}-${nextSequence()}`;
  if (carts.length < MAX_WARM_CARTS) carts.push(cartToken);
  else carts[Math.floor(random() * carts.length)] = cartToken;
  return { cartToken, warm: false };
}

function cartProduct(tenant: SeededTenant): string {
  return weighted(
    [
      [40, pick(tenant.hot, "p-0001")],
      [25, pick(tenant.fourStar, "p-0001")],
      [25, pick(tenant.regular, "p-0001")],
      [10, pick(tenant.empty, "p-none")],
    ],
    "p-0001",
  );
}

function croShopify(): Operation {
  const tenant = random() < 0.7 ? pilot : pick(shopifyCro, pilot);
  const { cartToken, warm } = cartFor(tenant);
  return {
    group: warm ? "cro.shopify.warm" : "cro.shopify.cold",
    call: shopifyRenderCall({
      clientId: input.shopifyClientId,
      clientSecret: input.shopifyClientSecret,
      shopDomain: tenant.shopKey,
      cart: { slot: CHECKOUT_SLOT, cartToken, productId: cartProduct(tenant) },
    }),
    expected: [200],
  };
}

function croCommerce(): Operation {
  const tenant = random() < 0.6 ? partner : pick(commerceCro, partner);
  const { cartToken, warm } = cartFor(tenant);
  return {
    group: warm ? "cro.commerce.warm" : "cro.commerce.cold",
    call: commerceRenderCall({
      clientId: input.commerceClientId,
      clientSecret: input.commerceClientSecret,
      orgId: tenant.shopKey,
      cart: { slot: CHECKOUT_SLOT, cartToken, productId: cartProduct(tenant) },
    }),
    expected: [200, 204],
  };
}

function qaRead(): Operation {
  const tenant = random() < 0.6 ? pilot : pick(paid, pilot);
  const productId = pick([...tenant.hot, ...tenant.regular], "p-0001");
  return {
    group: "qa.read",
    call: {
      method: "GET",
      path: `/v1/public/${tenant.publicKey}/products/${productId}/qa`,
      headers: { "x-forwarded-for": shopperIp() },
    },
    expected: [200],
  };
}

let orderCursor = input.workerIndex;

function verifiedBuyerWrite(): Operation {
  orderCursor += input.workerCount;
  const order = 1 + (orderCursor % pilot.orders);
  const token = mintCollectionLinkToken(keyring, {
    tenantId: pilot.id,
    requestId: randomUUID(),
    orderId: `lt-order-${order}`,
    boundIdentity: { customerId: `lt-buyer-${order}`, emailHmac: null },
  });
  return {
    group: "collect.verified_buyer_write",
    call: {
      method: "POST",
      path: `/v1/collect/${token}/submit`,
      headers: { "content-type": "application/json", "x-forwarded-for": shopperIp() },
      body: JSON.stringify({
        productId: pilotReviewed[order % pilotReviewed.length],
        rating: 1 + (order % 5),
        title: `Verified soak review ${order}`,
        body: `Soak verified-buyer review ${input.workerIndex}-${nextSequence()} for order ${order}: sturdy, well packed, as described.`,
      }),
    },
    expected: [200, 201],
  };
}

function onsiteWrite(): Operation {
  const tenant = pick(input.tenants, pilot);
  return {
    group: "collect.onsite_write",
    call: {
      method: "POST",
      path: `/v1/${tenant.publicKey}/reviews`,
      headers: { "content-type": "application/json", "x-forwarded-for": shopperIp() },
      body: JSON.stringify({
        productId: pick(tenant.regular, "p-0001"),
        rating: 1 + Math.floor(random() * 5),
        title: "Onsite soak review",
        body: `Soak onsite review ${input.workerIndex}-${nextSequence()}: fits well and the colour matches the photos.`,
        authorDisplayName: "Soak Shopper",
      }),
    },
    expected: [201],
  };
}

function questionWrite(): Operation {
  const tenant = random() < 0.5 ? pilot : pick(paid, pilot);
  return {
    group: "qa.question_write",
    call: {
      method: "POST",
      path: `/v1/public/${tenant.publicKey}/products/${pick(tenant.regular, "p-0001")}/questions`,
      headers: { "content-type": "application/json", "x-forwarded-for": shopperIp() },
      body: JSON.stringify({
        body: `Soak question ${input.workerIndex}-${nextSequence()}: is this dishwasher safe?`,
        authorDisplayName: "Soak Asker",
      }),
    },
    expected: [201],
  };
}

function adminRead(group: string, path: string, clientIp: string): Operation {
  const tenant = random() < 0.5 ? pilot : pick(others, partner);
  const role = random() < 0.5 ? "lead" : "moderator";
  return {
    group,
    call: adminCall({
      secret: input.adminHmac,
      method: "GET",
      path,
      tenantId: tenant.id,
      role: group === "admin.integrity_report" ? "lead" : role,
      headers: { "x-forwarded-for": clientIp },
    }),
    expected: [200],
  };
}

const OPERATIONS: readonly (readonly [number, (clientIp: string) => Operation])[] = [
  [18, pdpWarm],
  [13.5, pdpCold],
  [4.5, pdpSharedGroup],
  [4.5, pdpFourStar],
  [4.5, pdpEmpty],
  [21, croShopify],
  [14, croCommerce],
  [6, qaRead],
  [2, verifiedBuyerWrite],
  [1, onsiteWrite],
  [1, questionWrite],
  [3.4, (ip) => adminRead("admin.moderation_queue", "/v1/admin/moderation/queue", ip)],
  [3.3, (ip) => adminRead("admin.integrity_report", "/v1/admin/integrity", ip)],
  [3.3, (ip) => adminRead("admin.config_export", "/v1/config/export", ip)],
];

const groupIndex = new Map<string, number>();
let capacity = 1 << 16;
let count = 0;
let groupColumn = new Uint8Array(capacity);
let statusColumn = new Uint16Array(capacity);
let msColumn = new Float32Array(capacity);
let atColumn = new Float32Array(capacity);
const networkErrors: Record<string, number> = {};
const unexpected: { group: string; status: number; body: string }[] = [];

function grow(): void {
  capacity *= 2;
  const nextGroup = new Uint8Array(capacity);
  nextGroup.set(groupColumn);
  groupColumn = nextGroup;
  const nextStatus = new Uint16Array(capacity);
  nextStatus.set(statusColumn);
  statusColumn = nextStatus;
  const nextMs = new Float32Array(capacity);
  nextMs.set(msColumn);
  msColumn = nextMs;
  const nextAt = new Float32Array(capacity);
  nextAt.set(atColumn);
  atColumn = nextAt;
}

function record(group: string, status: number, ms: number, at: number): void {
  let index = groupIndex.get(group);
  if (index === undefined) {
    index = groupIndex.size;
    groupIndex.set(group, index);
  }
  if (count === capacity) grow();
  groupColumn[count] = index;
  statusColumn[count] = status;
  msColumn[count] = ms;
  atColumn[count] = at;
  count += 1;
}

async function virtualClient(deadline: number, clientIndex: number): Promise<void> {
  const adminIp = `10.120.${input.workerIndex}.${clientIndex + 1}`;
  while (Date.now() < deadline) {
    const operation = weighted(OPERATIONS, pdpWarm)(adminIp);
    const at = Date.now() - input.startAtEpochMs;
    const result = await http.send(operation.call);
    record(operation.group, result.status, result.ms, at);
    if (result.error) {
      networkErrors[result.error] = (networkErrors[result.error] ?? 0) + 1;
    } else if (!operation.expected.includes(result.status) && unexpected.length < 20) {
      unexpected.push({
        group: operation.group,
        status: result.status,
        body: result.body.toString("utf8").slice(0, 200),
      });
    }
  }
}

await sleep(Math.max(0, input.startAtEpochMs - Date.now()));
const deadline = input.startAtEpochMs + input.durationMs;
await Promise.all(
  Array.from({ length: input.clients }, (_, clientIndex) => virtualClient(deadline, clientIndex)),
);
http.close();

const output: SoakWorkerOutput = {
  groups: [...groupIndex.keys()],
  count,
  group: groupColumn,
  status: statusColumn,
  ms: msColumn,
  at: atColumn,
  networkErrors,
  unexpected,
};
parentPort?.postMessage(output, [
  groupColumn.buffer,
  statusColumn.buffer,
  msColumn.buffer,
  atColumn.buffer,
]);
