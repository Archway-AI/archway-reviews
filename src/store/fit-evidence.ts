import type { Db } from "./db.ts";
import {
  FIT_PERIOD,
  FIT_LIMIT,
  compareFit,
  fitWindow,
  merchantFitReport,
  type FitReview,
  type FitLanguage,
} from "../domain/fit-evidence.ts";

/** Read both periods and only published revisions in one snapshot. No generated text or cached excerpts. */
export async function productFit(
  db: Db,
  tenant: string,
  product: string,
  variant: string | null,
  now: Date,
  audience: "public" | "merchant" = "public",
  language: FitLanguage = "en",
) {
  const end = now.getTime() + 1;
  const { rows } = await db.query<FitReview & { period: number }>(
    `
 select p.period, v.id,v.revision,v.body,v.variant_id as "variantId"
 from (values(0,$4::timestamptz,$5::timestamptz),(1,$5::timestamptz,$6::timestamptz)) as p(period,lo,hi)
 cross join lateral (
  select r.id,r.published_revision as revision,rv.body,r.submitted_at,r.variant_id
  from review r
  join review_revision rv on rv.tenant_id=r.tenant_id and rv.review_id=r.id and rv.n=r.published_revision
  join tenant t on t.id=r.tenant_id and t.uninstalled_at is null and t.redact_requested_at is null and t.redacted_at is null
  where r.tenant_id=$1 and r.product_id=$2 and r.state='published' and rv.erased_at is null
    and ($3::text is null or r.variant_id=$3)
    and (r.language=$8 or ($8='en' and r.language is null))
    and r.submitted_at>=p.lo and r.submitted_at<p.hi
  order by r.submitted_at desc,r.id desc limit $7
 ) v
 order by p.period,v.submitted_at desc,v.id desc`,
    [
      tenant,
      product,
      variant,
      new Date(end - 2 * FIT_PERIOD),
      new Date(end - FIT_PERIOD),
      new Date(end),
      FIT_LIMIT + 1,
      language,
    ],
  );
  const recent = rows.filter((r) => r.period === 1);
  const earlier = rows.filter((r) => r.period === 0);
  return audience === "merchant" && variant === null
    ? merchantFitReport(recent, earlier, end, language)
    : compareFit(
        fitWindow(recent, end, language),
        fitWindow(earlier, end - FIT_PERIOD, language),
        language,
      );
}
