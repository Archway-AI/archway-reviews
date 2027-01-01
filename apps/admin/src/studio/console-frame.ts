/** The browser half of the shared menu: the one call that reads what Console knows. */
import type { ConsoleFrame } from "@archwayai/console-kit/frame";
import { useEffect, useMemo, useState } from "react";

export const CONSOLE_FRAME_ROUTE = "/api/console/frame";

export interface ConsoleFrameSource {
  /** Null when this app runs without Console, or inside another product's frame. */
  readonly consoleUrl: string | null;
  /** The signed-in person's access token. */
  readonly token: string | null;
  readonly basePath?: string;
  readonly fetchImpl?: typeof fetch;
}

/** Null when there is no Console, nobody signed in or no usable answer. */
export async function loadConsoleFrame(source: ConsoleFrameSource): Promise<ConsoleFrame | null> {
  if (!source.consoleUrl || !source.token) return null;
  try {
    const response = await (source.fetchImpl ?? fetch)(
      `${source.basePath ?? ""}${CONSOLE_FRAME_ROUTE}`,
      { headers: { accept: "application/json", authorization: `Bearer ${source.token}` } },
    );
    if (!response.ok) return null;
    const body = (await response.json()) as { readonly frame?: ConsoleFrame | null };
    return body.frame?.schema === "archway.console-frame.v1" ? body.frame : null;
  } catch {
    return null;
  }
}

/** Console's answer, why there is none, or "none" when this app runs without Console. */
export type ConsoleFrameState = ConsoleFrame | "loading" | "unavailable" | "none";

export function useConsoleFrame(source: ConsoleFrameSource): ConsoleFrameState {
  const { consoleUrl, token, basePath, fetchImpl } = source;
  // Hide the old menu on the first render of a new request, before effects run.
  const request = useMemo(() => Symbol(), [consoleUrl, token, basePath, fetchImpl]);
  const [read, setRead] = useState<{ request: symbol; frame: ConsoleFrame | "unavailable" }>();
  useEffect(() => {
    if (!consoleUrl || !token) return;
    let current = true;
    void loadConsoleFrame({
      consoleUrl,
      token,
      ...(basePath ? { basePath } : {}),
      ...(fetchImpl ? { fetchImpl } : {}),
    }).then((next) => {
      if (current)
        setRead({
          request,
          frame: next ? { ...next, links: consoleLinks(consoleUrl, next.links) } : "unavailable",
        });
    });
    return () => {
      current = false;
    };
  }, [consoleUrl, token, basePath, fetchImpl, request]);
  if (!consoleUrl || !token) return "none";
  return read?.request === request ? read.frame : "loading";
}

/** Console sends paths in Console. The frame needs whole addresses. */
function consoleLinks(consoleUrl: string, links: ConsoleFrame["links"]): ConsoleFrame["links"] {
  const { origin } = new URL(consoleUrl);
  const join = (path: string) => `${origin}${path}`;
  return {
    home: join(links.home),
    stores: join(links.stores),
    attention: join(links.attention),
    people: links.people === null ? null : join(links.people),
    orgSettings: links.orgSettings === null ? null : join(links.orgSettings),
    mySettings: join(links.mySettings),
  };
}
