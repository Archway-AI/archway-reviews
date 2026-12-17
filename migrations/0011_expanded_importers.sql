-- Wave 4 W4-B: Loox, Junip, Klaviyo Reviews and REVIEWS.io import sources. They share the
-- existing import pipeline (import keys, tombstone probe, external refs), so only the enum grows.

alter type review_source add value if not exists 'import_loox';
alter type review_source add value if not exists 'import_junip';
alter type review_source add value if not exists 'import_klaviyo';
alter type review_source add value if not exists 'import_reviewsio';
