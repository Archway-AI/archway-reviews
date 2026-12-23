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
}

/** One per signed-in store, outside the page, so an import goes on while the person looks around. */
const stores = new WeakMap<ReviewsAdminClient, ImportJobStore>();

export function importJobStore(client: ReviewsAdminClient): ImportJobStore {
  const known = stores.get(client);
  if (known) return known;
  let job: ImportJob = { status: "idle" };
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
  };
  stores.set(client, store);
  return store;
}

export const useImportJob = ({ subscribe, get }: ImportJobStore): ImportJob =>
  useSyncExternalStore(subscribe, get, get);
