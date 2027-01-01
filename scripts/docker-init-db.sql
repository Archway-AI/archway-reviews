-- First-boot init for the postgres service in compose.yaml. The postgres image runs this once, as
-- the owner, on an empty data directory. It creates the least-privilege application role before
-- the first migration, as docs/pilot-cutover-runbook.md section 1 requires. The `migrate` service
-- then runs the migrations and scripts/grant-app-role.sql.
--
-- The password comes from REVIEWS_APP_PASSWORD in the container environment, never from this file.
\getenv app_password REVIEWS_APP_PASSWORD
create role reviews_app login password :'app_password'
  nosuperuser nocreatedb nocreaterole noinherit nobypassrls;
