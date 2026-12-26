import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { createPublicReads } from "../../src/service/public-reads.ts";
import { reviewsAppPool } from "../support/db.ts";
import { createWorld, lead, reviewInput } from "../support/world.ts";

it("retains historical restrictions after a definition changes without restricting a second shop", async () => {
  const w = await createWorld();
  const pool = await reviewsAppPool(w.pool);
  try {
    const restricted = await w.tenant();
    const other = await w.tenant();
    const reads = createPublicReads(pool);
    for (const { id } of [restricted, other]) {
      const { reviewId } = await w.core.submitReview(id, reviewInput());
      await w.decide(id, reviewId, { action: "publish" }, lead, "publish-" + reviewId);
      await w.pool.query(
        `insert into review_attribute
         (tenant_id,review_id,attribute_key,attribute_label,value_text,created_at)
         values ($1,$2,'width','Width','Wide',now()), ($1,$2,'use','Use','Sport',now())`,
        [id, reviewId],
      );
    }
    await w.pool.query(
      `insert into custom_question_definition
       (tenant_id,attribute_key,label,kind,options,scope,variant_product_id,variant_ids,
        display_on_review_card,created_at,updated_at)
       values ($1,'width','Width','single_choice','{Wide,Narrow}','variants','prod-1','{small}',null,now(),now()),
              ($1,'use','Use','profile_attribute','{Sport,Leisure}','store',null,null,false,now(),now())`,
      [restricted.id],
    );
    const sql = readFileSync(
      new URL("../../migrations/0055_restrict_historical_answers.sql", import.meta.url),
      "utf8",
    );
    await w.pool.query("begin;" + sql + "\ncommit;");
    await w.pool.query(
      `update custom_question_definition set scope='store',variant_product_id=null,variant_ids=null,
       display_on_review_card=case when kind='profile_attribute' then true end where tenant_id=$1`,
      [restricted.id],
    );
    await w.pool.query("begin;" + sql + "\ncommit;");
    const first = await reads.productWidgetBundle(restricted.id, "prod-1", {});
    expect(first.attributes.map((a) => a.attributeKey)).toEqual(["use"]);
    expect(first.reviews[0]?.attributes).toEqual([]);
    const second = await reads.productWidgetBundle(other.id, "prod-1", {});
    expect(second.attributes.map((a) => a.attributeKey)).toEqual(["use", "width"]);
    expect(second.reviews[0]?.attributes.map((a) => a.key)).toEqual(["use", "width"]);
  } finally {
    await pool.end();
    await w.close();
  }
});
