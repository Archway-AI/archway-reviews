import { useSyncExternalStore } from "react";
import type { ImportReport } from "../../../../../../src/service/importers.ts";
import type { AdminImportFormat, ReviewsAdminClient } from "../../../client.ts";

interface ImportFile {
  readonly format: AdminImportFormat;
  readonly rowsInFile: number | null;
}

export type ImportJob =
  | { readonly status: "idle" }
  | (ImportFile & { readonly status: "running" | "stopped"; readonly rowsDone: number })
  | (ImportFile & { readonly status: "finished"; readonly report: ImportReport });

interface ImportJobStore {
  readonly get: () => ImportJob;
  readonly set: (job: ImportJob) => void;
  readonly subscribe: (listener: () => void) => () => void;
  /** Starts a run. The signal says when to send no further part. */
  readonly begin: () => AbortSignal;
  /** Ends the run after the part on its way, so nothing goes up once the person is signed out. */
  readonly stop: () => void;
  /** Says the import page is open, until the returned function runs. */
  readonly openPage: () => () => void;
  readonly isPageOpen: () => boolean;
}

/** One per signed-in store, outside the page, so an import goes on while the person looks around. */
const stores = new WeakMap<ReviewsAdminClient, ImportJobStore>();

export function importJobStore(client: ReviewsAdminClient): ImportJobStore {
  const known = stores.get(client);
  if (known) return known;
  let job: ImportJob = { status: "idle" };
  let run = new AbortController();
  let pages = 0;
  const listeners = new Set<() => void>();
  const store: ImportJobStore = {
    get: () => job,
    set: (next) => {
      job = next;
      for (const listener of listeners) listener();
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    begin: () => {
      run = new AbortController();
      return run.signal;
    },
    stop: () => run.abort(),
    openPage: () => {
      pages++;
      return () => {
        pages--;
        if (pages === 0 && job.status === "finished") store.set({ status: "idle" });
      };
    },
    isPageOpen: () => pages > 0,
  };
  stores.set(client, store);
  return store;
}

export const useImportJob = ({ subscribe, get }: ImportJobStore): ImportJob =>
  useSyncExternalStore(subscribe, get, get);
