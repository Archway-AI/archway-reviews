// Single source of truth for Archway Reviews Studio build outputs and bare-metal/container
// service endpoints. Imported by Vite, the Studio server, bundle measurement, and deploy
// verification so build paths and probe defaults cannot drift apart.

/** Vite build `outDir`, relative to `apps/admin`. */
export const ADMIN_CLIENT_OUT_DIR = "dist/client";

/** Built Studio client directory, relative to the repository root. */
export const ADMIN_CLIENT_REPO_DIR = `apps/admin/${ADMIN_CLIENT_OUT_DIR}`;

/** Entry HTML file inside the built Studio client directory. */
export const ADMIN_CLIENT_INDEX_FILE = "index.html";

/** Vite manifest path inside the built Studio client directory. */
export const ADMIN_CLIENT_MANIFEST_REL = ".vite/manifest.json";

/** Built Studio entry HTML, relative to the repository root. */
export const ADMIN_CLIENT_REPO_INDEX = `${ADMIN_CLIENT_REPO_DIR}/${ADMIN_CLIENT_INDEX_FILE}`;

/** Built Studio Vite manifest, relative to the repository root. */
export const ADMIN_CLIENT_REPO_MANIFEST = `${ADMIN_CLIENT_REPO_DIR}/${ADMIN_CLIENT_MANIFEST_REL}`;

/**
 * Legacy wrong path repeatedly checked by ad-hoc deploy scripts before this contract existed.
 * Kept here solely so static deploy verification can reject regressions with an exact pointer.
 */
export const ADMIN_CLIENT_WRONG_INDEX = "apps/admin/dist/index.html";

/** Default listening port for Archway Reviews Studio (`apps/admin/src/studio/server.ts`). */
export const ADMIN_DEFAULT_PORT = 4420;
export const ADMIN_READY_PATH = "/api/ready";
export const ADMIN_HEALTH_PATH = "/api/health";
export const ADMIN_ENTRYPOINT = "apps/admin/src/studio/server.ts";

/** Default listening port for Archway Reviews API (`src/runtime/server.ts`). */
export const API_DEFAULT_PORT = 3000;
export const API_READY_PATH = "/readyz";
export const API_HEALTH_PATH = "/healthz";
export const API_ENTRYPOINT = "src/runtime/server.ts";
