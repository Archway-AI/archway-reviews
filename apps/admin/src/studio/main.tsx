import "./styles.css";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { createReviewsAdminClient, type ReviewsAdminClient } from "../client.ts";
import { createShopifyEmbeddedAdminClient } from "../shopify-embedded.ts";
import {
  AUTH_CALLBACK_PATH,
  browserAuthEnv,
  createStudioAuth,
  type StudioAuth,
  withoutNamedStore,
} from "./auth.ts";
import { parseStudioSession, type StudioSession } from "./session.ts";
import { StudioApp, type StudioAppProps } from "./StudioApp.tsx";
import { STUDIO_VIEWS } from "./views.ts";

declare global {
  interface Window {
    shopify?: { idToken(): Promise<string> };
  }
}

async function loadSession(): Promise<StudioSession> {
  const boot = document.getElementById("reviews-studio-boot")?.textContent;
  if (boot) {
    try {
      return parseStudioSession(JSON.parse(boot));
    } catch {
      return parseStudioSession({});
    }
  }
  const response = await fetch("/api/session", { headers: { accept: "application/json" } }).catch(
    () => null,
  );
  return parseStudioSession(response?.ok ? await response.json() : {});
}

async function createClient(
  session: StudioSession,
  auth: StudioAuth | null,
): Promise<ReviewsAdminClient> {
  if (session.mode === "sample")
    return (await import("./sample-data.ts")).createSampleReviewsAdminClient();
  const bffBaseUrl = `${window.location.origin}${session.basePath ?? ""}/api`;
  const shopify = window.shopify;
  if (session.shopifyEmbedded && shopify)
    return createShopifyEmbeddedAdminClient({
      bffBaseUrl,
      getSessionToken: () => shopify.idToken(),
    });
  return createReviewsAdminClient({
    baseUrl: bffBaseUrl,
    async getHeaders(): Promise<Record<string, string>> {
      const token = auth?.getAccessToken();
      return token ? { authorization: `Bearer ${token}` } : {};
    },
    async fetchImpl(input, init) {
      const response = await fetch(input, init);
      if (response.status === 401) auth?.markUnauthorized();
      return response;
    },
  });
}

const session = await loadSession();
const basePath = session.basePath ?? "";
const auth =
  session.mode === "live" && !session.shopifyEmbedded
    ? createStudioAuth(session.oidc, browserAuthEnv(), basePath)
    : null;
let signInFailed: StudioAppProps["signInFailed"];
let leaving = false;
const normalizedPathname = window.location.pathname.replace(/\/+$/, "") || "/";
if (normalizedPathname === `${basePath}${AUTH_CALLBACK_PATH}`) {
  // Blocked storage or a failed exchange must show the sign-in screen, never a blank page.
  const result = auth
    ? await auth
        .completeSignIn()
        .catch(() => ({ ok: false, returnTo: basePath || "/", reason: undefined }))
    : { ok: false, returnTo: basePath || "/", reason: undefined };
  if (!result.ok) signInFailed = result.reason ?? "unfinished";
  window.history.replaceState(null, "", result.returnTo);
} else if (auth?.needsNamedStore()) {
  // Console opened Studio for this store, so its sign-in starts without another click.
  leaving = (await auth.signIn({ replace: true }).catch(() => null)) === "redirected";
} else if (auth?.oidc?.resource) {
  window.history.replaceState(null, "", withoutNamedStore(window.location.href));
}
const client = await createClient(session, auth);
const root = document.getElementById("root");
if (root && !leaving)
  createRoot(root).render(
    <StrictMode>
      <StudioApp
        session={session}
        client={client}
        views={STUDIO_VIEWS}
        {...(auth ? { auth } : {})}
        {...(signInFailed ? { signInFailed } : {})}
      />
    </StrictMode>,
  );
