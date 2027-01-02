import "./styles.css";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { createReviewsAdminClient, type ReviewsAdminClient } from "../client.ts";
import { createShopifyEmbeddedAdminClient } from "../shopify-embedded.ts";
import {
  AUTH_CALLBACK_PATH,
  browserAuthEnv,
  createLocalStudioAuth,
  createStudioAuth,
  readAuthErrorParam,
  storeIdParam,
  type StudioAuth,
  withStoreParam,
} from "./auth.ts";
import { parseStudioSession, type StudioSession } from "./session.ts";
import { StudioApp } from "./StudioApp.tsx";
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
  session.mode !== "live" || session.shopifyEmbedded
    ? null
    : session.authMode === "local"
      ? createLocalStudioAuth({
          signedIn: session.signedIn,
          origin: window.location.origin,
          basePath,
          fetchImpl: (input, init) => fetch(input, init),
        })
      : createStudioAuth(session.oidc, browserAuthEnv(), basePath);
let signInFailed = false;
let signInErrorMessage: string | null = null;
const normalizedPathname = window.location.pathname.replace(/\/+$/, "") || "/";
if (normalizedPathname === `${basePath}${AUTH_CALLBACK_PATH}`) {
  const callbackSearch = window.location.search;
  const callbackError = readAuthErrorParam(callbackSearch);
  const callbackOauthError = new URLSearchParams(callbackSearch).get("error")?.trim() ?? "";
  // Blocked storage or a failed exchange must show the sign-in screen, never a blank page.
  const result = auth
    ? await auth.completeSignIn().catch(() => ({ ok: false, returnTo: basePath || "/" }))
    : { ok: false, returnTo: basePath || "/" };
  signInFailed = !result.ok;
  let nextUrl = result.returnTo;
  if (!result.ok) {
    signInErrorMessage = callbackError;
    const target = new URL(result.returnTo, window.location.origin);
    if (callbackOauthError === "access_denied") {
      target.searchParams.set("error", "access_denied");
    } else {
      target.searchParams.set("auth_error", "1");
    }
    nextUrl = target.pathname + target.search + target.hash;
  }
  window.history.replaceState(null, "", nextUrl);
}
const signedInStore = auth?.oidc?.resource ? (auth.getStoreId?.() ?? null) : null;
if (signedInStore && !storeIdParam(window.location.search)) {
  const { pathname, search, hash } = window.location;
  window.history.replaceState(null, "", withStoreParam(pathname + search + hash, signedInStore));
}
const client = await createClient(session, auth);
const root = document.getElementById("root");
if (root)
  createRoot(root).render(
    <StrictMode>
      <StudioApp
        session={session}
        client={client}
        views={STUDIO_VIEWS}
        {...(auth ? { auth } : {})}
        signInFailed={signInFailed}
        signInErrorMessage={signInErrorMessage}
      />
    </StrictMode>,
  );
