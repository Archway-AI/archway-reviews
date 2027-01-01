import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createProductGroupsHandler } from "../../src/api/product-groups.ts";
import { createProductGroupService } from "../../src/service/product-groups.ts";
import { createWorld, lead, moderator, type World } from "../support/world.ts";

const APP = "https://reviews.example.org";

let w: World;
beforeAll(async () => {
  w = await createWorld();
});
afterAll(async () => {
  await w.close();
});

async function setup() {
  const owner = await w.tenant();
  const sister = await w.tenant();
  const productGroups = createProductGroupService({ pool: w.pool, clock: w.clock });
  const handlerFor = (tenantId: string) =>
    createProductGroupsHandler({
      pool: w.pool,
      productGroups,
      authenticate: async () => ({ tenantId, actor: lead }),
    });
  const send = async (
    tenantId: string,
    method: string,
    path: string,
    body?: unknown,
  ): Promise<{ status: number; json: Record<string, unknown> }> => {
    const res = await handlerFor(tenantId)(
      new Request(`${APP}${path}`, {
        method,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    );
    return { status: res.status, json: (await res.json()) as Record<string, unknown> };
  };
  return { owner: owner.id, sister: sister.id, send };
}

const create = (groupKey: string) => ({
  groupKey,
  scope: "bundle",
  title: "Group",
  members: [
    { productId: "p-1", role: "primary" },
    { productId: "p-2", role: "member" },
  ],
});

describe("product group admin routes", () => {
  it("removes a member from a group named incoming-shares", async () => {
    const { owner, send } = await setup();
    expect(
      (await send(owner, "POST", "/v1/admin/product-groups", create("incoming-shares"))).status,
    ).toBe(200);

    const removed = await send(
      owner,
      "DELETE",
      "/v1/admin/product-groups/incoming-shares/members?productId=p-2",
    );
    expect(removed).toEqual({ status: 200, json: { removed: true } });
    const { json } = await send(owner, "GET", "/v1/admin/product-groups");
    expect(json.groups).toMatchObject([{ groupKey: "incoming-shares", productIds: ["p-1"] }]);
  });

  it("still accepts and revokes incoming shares by share id", async () => {
    const { owner, sister, send } = await setup();
    await send(owner, "POST", "/v1/admin/product-groups", create("kettles"));
    const granted = await send(owner, "POST", "/v1/admin/product-groups/kettles/shares", {
      targetTenantId: sister,
      targetProductId: "sister-1",
    });
    expect(granted.status).toBe(201);
    const shareId = String(granted.json.id);

    const accepted = await send(
      sister,
      "POST",
      `/v1/admin/product-groups/incoming-shares/${shareId}/accept`,
    );
    expect(accepted.status).toBe(200);
    expect(
      await send(sister, "DELETE", `/v1/admin/product-groups/incoming-shares/${shareId}`),
    ).toEqual({ status: 200, json: { revoked: true } });
  });

  it("manages members and shares of a slash-containing key through body and query", async () => {
    const { owner, sister, send } = await setup();
    await send(owner, "POST", "/v1/admin/product-groups", create("season/winter"));

    const grown = await send(owner, "POST", "/v1/admin/product-groups/members", {
      groupKey: "season/winter",
      productId: "p-3",
      role: "variant",
    });
    expect(grown.status).toBe(200);
    expect(grown.json.productIds).toEqual(expect.arrayContaining(["p-1", "p-2", "p-3"]));

    const removed = await send(
      owner,
      "DELETE",
      `/v1/admin/product-groups/members?groupKey=${encodeURIComponent("season/winter")}&productId=p-1`,
    );
    expect(removed).toEqual({ status: 200, json: { removed: true } });

    const granted = await send(owner, "POST", "/v1/admin/product-groups/shares", {
      groupKey: "season/winter",
      targetTenantId: sister,
      targetProductId: "sister-1",
    });
    expect(granted.status).toBe(201);

    const revoked = await send(
      owner,
      "DELETE",
      `/v1/admin/product-groups/shares/${String(granted.json.id)}?groupKey=${encodeURIComponent("season/winter")}`,
    );
    expect(revoked).toEqual({ status: 200, json: { revoked: true } });

    const { json } = await send(owner, "GET", "/v1/admin/product-groups");
    expect(json.groups).toMatchObject([
      { groupKey: "season/winter", productIds: expect.arrayContaining(["p-2", "p-3"]) },
    ]);
    expect((json.groups as { productIds: string[] }[])[0]?.productIds).toHaveLength(2);
  });

  it.each([
    ["body-addressed", "/v1/admin/product-groups/members", { groupKey: "keep" }],
    ["key-addressed", "/v1/admin/product-groups/keep/members", {}],
  ])("preserves existing roles on a %s member add when asked", async (_name, path, extra) => {
    const { owner, send } = await setup();
    await send(owner, "POST", "/v1/admin/product-groups", create("keep"));
    const members = [{ productId: "p-1" }, { productId: "p-3" }];

    const bad = await send(owner, "POST", path, {
      ...extra,
      members,
      preserveExistingRoles: "yes",
    });
    expect(bad.status).toBe(400);

    const kept = await send(owner, "POST", path, {
      ...extra,
      members,
      preserveExistingRoles: true,
    });
    expect(kept.status).toBe(200);
    expect(kept.json.productIds).toEqual(["p-1", "p-2", "p-3"]);
    const rows = await w.pool.query<{ product_id: string; role: string }>(
      `select m.product_id, m.role from product_review_group_member m
       join product_review_group g on g.id = m.group_id and g.tenant_id = m.tenant_id
       where g.tenant_id = $1 and g.group_key = 'keep' order by m.product_id`,
      [owner],
    );
    expect(rows.rows).toEqual([
      { product_id: "p-1", role: "primary" },
      { product_id: "p-2", role: "member" },
      { product_id: "p-3", role: "member" },
    ]);

    await send(owner, "POST", path, { ...extra, members: [{ productId: "p-1" }] });
    const after = await w.pool.query(
      `select role from product_review_group_member where tenant_id = $1 and product_id = 'p-1'`,
      [owner],
    );
    expect(after.rows).toEqual([{ role: "member" }]);
  });

  it("refuses a body-addressed member add without a groupKey", async () => {
    const { owner, send } = await setup();
    const res = await send(owner, "POST", "/v1/admin/product-groups/members", {
      productId: "p-3",
    });
    expect(res.status).toBe(400);
  });

  it.each(["kettles", "season/winter"])(
    "answers 409 group_already_exists for createOnly on an existing key %s and changes nothing",
    async (key) => {
      const { owner, send } = await setup();
      await send(owner, "POST", "/v1/admin/product-groups", create(key));
      const before = (await send(owner, "GET", "/v1/admin/product-groups")).json;

      const res = await send(owner, "POST", "/v1/admin/product-groups", {
        groupKey: key,
        scope: "sku_family",
        title: "Replacement",
        createOnly: true,
        members: [{ productId: "p-9", role: "variant" }],
      });
      expect(res).toEqual({ status: 409, json: { error: "group_already_exists" } });
      expect((await send(owner, "GET", "/v1/admin/product-groups")).json).toEqual(before);
    },
  );

  it("creates a new group and its members with createOnly", async () => {
    const { owner, send } = await setup();
    const res = await send(owner, "POST", "/v1/admin/product-groups", {
      ...create("season/summer"),
      createOnly: true,
    });
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({ groupKey: "season/summer", productIds: ["p-1", "p-2"] });
    const { json } = await send(owner, "GET", "/v1/admin/product-groups");
    expect(json.groups).toMatchObject([{ groupKey: "season/summer", title: "Group" }]);
  });

  it("creates nothing when createOnly members are invalid", async () => {
    const { owner, send } = await setup();
    const res = await send(owner, "POST", "/v1/admin/product-groups", {
      ...create("half-made"),
      members: [{ productId: "p-1", role: "bogus" }],
      createOnly: true,
    });
    expect(res.status).toBe(400);
    expect((await send(owner, "GET", "/v1/admin/product-groups")).json).toEqual({ groups: [] });
  });

  it("rejects a non-boolean createOnly", async () => {
    const { owner, send } = await setup();
    const res = await send(owner, "POST", "/v1/admin/product-groups", {
      ...create("kettles"),
      createOnly: "yes",
    });
    expect(res.status).toBe(400);
    expect(res.json).toMatchObject({ error: "invalid_command", detail: { field: "createOnly" } });
  });

  it("still upserts an existing group without createOnly or with createOnly false", async () => {
    const { owner, send } = await setup();
    await send(owner, "POST", "/v1/admin/product-groups", create("kettles"));
    for (const extra of [{}, { createOnly: false }]) {
      const res = await send(owner, "POST", "/v1/admin/product-groups", {
        groupKey: "kettles",
        scope: "sku_family",
        title: `Renamed ${JSON.stringify(extra)}`,
        ...extra,
      });
      expect(res.status).toBe(200);
      expect(res.json).toMatchObject({
        scope: "sku_family",
        title: expect.stringContaining("Renamed"),
      });
    }
  });

  it("deletes a group by key, lead only, with 404 for a missing or other tenant's group", async () => {
    const { owner, sister, send } = await setup();
    await send(owner, "POST", "/v1/admin/product-groups", create("kettles"));
    await send(owner, "POST", "/v1/admin/product-groups", create("season/winter"));

    const asModerator = createProductGroupsHandler({
      pool: w.pool,
      productGroups: createProductGroupService({ pool: w.pool, clock: w.clock }),
      authenticate: async () => ({ tenantId: owner, actor: moderator }),
    });
    expect(
      (
        await asModerator(
          new Request(`${APP}/v1/admin/product-groups/kettles`, { method: "DELETE" }),
        )
      ).status,
    ).toBe(403);
    expect((await send(sister, "DELETE", "/v1/admin/product-groups/kettles")).status).toBe(404);

    expect(await send(owner, "DELETE", "/v1/admin/product-groups/kettles")).toEqual({
      status: 200,
      json: { deleted: true, productIds: ["p-1", "p-2"] },
    });
    expect((await send(owner, "DELETE", "/v1/admin/product-groups/kettles")).status).toBe(404);
    // A slash-containing key is addressed by its encoded segment.
    expect((await send(owner, "DELETE", "/v1/admin/product-groups/season%2Fwinter")).status).toBe(
      200,
    );
    expect((await send(owner, "GET", "/v1/admin/product-groups")).json.groups).toEqual([]);
  });
});
