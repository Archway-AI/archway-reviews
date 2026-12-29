SET LOCAL lock_timeout = '5s';

CREATE OR REPLACE FUNCTION public.archway_tenant_id()
RETURNS uuid
LANGUAGE sql
STABLE
SECURITY INVOKER
PARALLEL RESTRICTED
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT NULLIF(pg_catalog.current_setting('app.workspace_id', true), '')::uuid;
$$;

COMMENT ON FUNCTION public.archway_tenant_id() IS
  'Step 6 tenant scope helper reads only app.workspace_id. The legacy app.tenant_id setting is retired and ignored.';
