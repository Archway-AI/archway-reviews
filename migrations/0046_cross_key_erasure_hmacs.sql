-- Cross-key erasure HMAC linkage across contact ciphertext retention windows (FINAL11-P1-02).
--
-- Stores only non-reversible tenant-keyed HMAC-SHA256 digests (`email_hmac` across held keyring
-- versions) — zero plaintext PII — on `sampling_recipient` and `review_request_order` so that
-- omitted-email GDPR redactions running after 90-day ciphertext retention clears `email_enc` /
-- `recipient_email_enc` still reconcile rotated-key rows, delete/scrub them, erase linked
-- reviews/Q&A, and write rotated-key `erasure_locked` suppressions.
--
-- Cleared atomically when a row is scrubbed (`review_request_order`) or deleted
-- (`sampling_recipient`, 365-day retention, `customers/redact`, `shop/redact`).
-- Both tables already enforce ENABLE + FORCE ROW LEVEL SECURITY and `reviews_app` grants.

alter table public.sampling_recipient
  add column if not exists retained_email_hmacs text[] not null default '{}'::text[];

create index if not exists sampling_recipient_retained_email_hmacs_idx
  on public.sampling_recipient using gin (retained_email_hmacs);

alter table public.review_request_order
  add column if not exists retained_email_hmacs text[] not null default '{}'::text[];

create index if not exists review_request_order_retained_email_hmacs_idx
  on public.review_request_order using gin (retained_email_hmacs);
