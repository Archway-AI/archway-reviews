-- Wave 0-A: a second review-request reminder and the delivery stamp for automatic coupons.
--
-- `request_policy.reminders` allows 0..2, but `request_step` held only `first` and `reminder`.
-- `reminder` stays the first reminder so existing rows keep their meaning; `reminder_2` is the
-- second. The new label is not used in this transaction (ALTER TYPE ... ADD VALUE rule).
alter type public.request_step add value if not exists 'reminder_2' after 'reminder';

-- When the coupon delivery email was accepted by the mail provider. Null until then, and null for
-- coupons issued by hand or with no deliverable address. The row keeps its FORCE RLS tenant
-- policy, its `on delete cascade` from `review`, and `shop/redact` deletes it with the tenant.
alter table public.incentive_issuance
  add column if not exists emailed_at timestamptz;
