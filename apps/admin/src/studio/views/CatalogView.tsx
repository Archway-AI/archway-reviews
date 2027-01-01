import { DialogFooter } from "@archwayai/ui";
import { TriangleAlert } from "lucide-react";
import { PageActions } from "@archwayai/ui/frame";
import { OneTimeDialog } from "./OneTimeDialog.tsx";
import { Disclosure, Checkbox } from "@archwayai/ui";
import { CHANNEL_LABELS, PARTNER_OPTIONS, partnerLabel } from "./catalog/channels.ts";
import { catalogName, useCatalogProducts } from "./catalog/products.ts";
import { IMPORT_SOURCE, IMPORT_VENDORS } from "./importing/vendors.ts";
import { ProductPicker } from "./reviews/ProductPicker.tsx";
import { ConfirmAction } from "./ConfirmAction.tsx";
import { Card, DataTable, SidePanel } from "@archwayai/ui";
import {
  Badge,
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  SelectField,
} from "@archwayai/ui";
import { Upload, X } from "lucide-react";
import {
  type ChangeEvent,
  type DragEvent,
  type ReactNode,
  useEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
} from "react";
import type { ProductGroup, ProductGroupScope } from "../../../../../src/domain/product-groups.ts";
import type {
  GoogleSellerRatingsEligibility,
  RetailSyndicationPartner,
  SyndicationTransport,
} from "../../../../../src/domain/retail-syndication-delivery.ts";
import {
  SYNDICATION_CHANNELS,
  type SyndicationChannel,
} from "../../../../../src/domain/syndication-feed.ts";
import type { ImportReport } from "../../../../../src/service/importers.ts";
import type { SyndicationChannelStatus } from "../../../../../src/service/syndication-feed.ts";
import type {
  SyndicationDeliveryView,
  SyndicationTargetView,
} from "../../../../../src/service/retail-syndication-delivery.ts";
import {
  type AdminImportFormat,
  type AdminImportHistoryEntry,
  type AdminSyndicationAnalytics,
  type AdminSyndicationTargetInput,
  type AdminProductGroupShare,
  type FeedTokenRotation,
  type UpsertProductGroupInput,
} from "../../client.ts";
import { IMPORT_FORMAT_OPTIONS } from "../../index.tsx";
import { activeTab } from "../routes.ts";
import {
  describeError,
  useAction,
  useLeadOnly,
  useResource,
  useSetupCounts,
  useStudio,
} from "../runtime.tsx";
import { syndicationStatusBadge } from "./syndication-status.ts";
import { SamplingTab } from "./catalog/SamplingTab.tsx";
import { ShopAppCard } from "./catalog/ShopAppCard.tsx";
import {
  Empty,
  Field,
  Mono,
  Page,
  PageHeader,
  ResourceView,
  RouteTabs,
  SectionCard,
  TechnicalDetails,
  inputClass,
  useStoreTime,
} from "../ui.tsx";
import {
  describeImport,
  gotEverything,
  ImportProgress,
  ImportResult,
} from "./importing/ImportResult.tsx";
import { ServerPreview } from "./importing/ServerPreview.tsx";
import {
  importJobStore,
  useImportJob,
  type ImportOutcome,
  type ImportJob,
} from "./importing/job.ts";
import {
  countCsvRows,
  countCsvRowsInBlob,
  csvParts,
  findCompletedPart,
  hashCsvFile,
  importedBefore,
  importParts,
  IN_MEMORY_CSV_BYTES,
  type LargeCsv,
  PART_ROWS,
  partBatchHash,
  readCsvHead,
} from "./importing/parts.ts";
import { REMODERATION_ANCHOR, RemoderationPanel } from "./importing/RemoderationPanel.tsx";
import { LeadOnlyNotice, RoleBadge } from "./LeadOnlyNotice.tsx";
import { FileCheck } from "./importing/FileCheck.tsx";
import { canCheck } from "./importing/file-check.ts";
import { copyPictures } from "./importing/pictures.ts";
import { SourceAppSelect, sourceVendor } from "./importing/SourceAppSelect.tsx";

export const CATALOG_RESOURCE_KEYS = {
  productGroups: "listProductGroups",
  incomingShares: "listIncomingShares",
  feedStatus: "listFeedStatus",
  syndicationTargets: "listSyndicationTargets",
  syndicationDeliveries: "listSyndicationDeliveries",
  gsrEligibility: "getGsrEligibility",
  syndicationAnalytics: "getSyndicationAnalytics",
} as const;

/** XML goes up in one piece. A CSV goes up in parts, and above 20 MB it is read in slices. */
const isXmlName = (name: string): boolean => /\.xml$/i.test(name);
const maxImportMegabytes = (name: string): number => (isXmlName(name) ? 5 : 150);
const GSR_MIN_REVIEWS = 100;

export { CHANNEL_LABELS };
const CHANNEL_HELP: Readonly<Record<SyndicationChannel, string>> = {
  google_v2_4: "Google Merchant Center",
  meta_commerce: "Facebook and Instagram shops",
  tiktok_shop: "TikTok Shop",
  retail_syndication: "Sends your published reviews to retail partners you connect below.",
};

const TRANSPORT_OPTIONS = [
  { value: "https_push", label: "Web address" },
  { value: "signed_put", label: "Signed upload" },
  { value: "sftp_manifest", label: "File drop (SFTP manifest)" },
  { value: "sftp_direct", label: "Secure file transfer" },
] as const satisfies readonly { value: SyndicationTransport; label: string }[];

const SCOPE_OPTIONS = [
  { value: "sku_family", label: "Product family" },
  { value: "bundle", label: "Bundle" },
  { value: "regional_store", label: "Regional store" },
  { value: "sister_storefront", label: "Sister storefront" },
] as const satisfies readonly { value: ProductGroupScope; label: string }[];

const CHANNEL_OPTIONS = SYNDICATION_CHANNELS.map((value) => ({
  value,
  label: CHANNEL_LABELS[value],
}));

function scopeLabel(scope: ProductGroupScope): string {
  return SCOPE_OPTIONS.find((option) => option.value === scope)?.label ?? scope;
}

export function feedPublicUrl(publicApiUrl: string | null, rotation: FeedTokenRotation): string {
  if (!rotation.path) return rotation.token;
  if (!publicApiUrl) return rotation.path;
  return `${publicApiUrl.replace(/\/+$/, "")}${rotation.path.startsWith("/") ? "" : "/"}${rotation.path}`;
}

export function validateEndpointUrl(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed) return "Enter the partner's endpoint URL.";
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return "Enter a full web address, like https://partner.example.com/reviews.";
  }
  if (url.protocol !== "https:") return "The endpoint must start with https://.";
  if (url.hash) return "Remove the # part from the endpoint URL.";
  return null;
}

/** Mirrors `isSafeKey` in src/domain/content.ts, which the API applies to group keys. */
export const GROUP_KEY_PATTERN = /^[A-Za-z0-9_:./-]{1,128}$/;

export function validateGroupKey(value: string): string | null {
  if (!value) return "Enter a short key for this group.";
  if (!GROUP_KEY_PATTERN.test(value))
    return "Use up to 128 letters, numbers, or the characters _ : . / - with no spaces.";
  return null;
}

function splitSkus(value: string): string[] {
  return [...new Set(value.split(/[\s,]+/).filter((sku) => sku.length > 0))];
}

function InlineError(props: { readonly error: unknown }) {
  if (!props.error) return null;
  const copy = describeError(props.error);
  return (
    <p role="alert" className="text-sm text-ds-danger">
      {copy.title}. {copy.description}
    </p>
  );
}

function ButtonRow(props: { readonly children: ReactNode }) {
  return <div className="flex min-w-0 flex-wrap items-center gap-2">{props.children}</div>;
}

export function ImportDetailTables(props: {
  readonly report: Pick<ImportReport, "unmapped" | "conflicts" | "rejectedMediaUrls">;
}) {
  const { report } = props;
  return (
    <div className="min-w-0 space-y-3" data-import-details="">
      <ImportRowsTable title="Why it was left out" rows={report.unmapped} id="unmapped" />
      <ImportRowsTable title="Rows that conflicted" rows={report.conflicts} id="conflicts" />
      {report.rejectedMediaUrls.length > 0 ? (
        <Disclosure
          className="min-w-0 rounded-ds-md border border-ds-line bg-ds-card px-3 py-2 text-sm"
          data-import-table="rejected"
          summary={<>Photo and video links we blocked ({report.rejectedMediaUrls.length})</>}
        >
          <p className="mt-2 text-xs text-ds-muted">
            These links were not secure web addresses, or pointed somewhere we do not fetch from.
            The reviews were still imported without that media.
          </p>
          <div className="mt-2 overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead className="text-xs text-ds-muted">
                <tr>
                  <th className="py-1 pr-3 font-medium">Link</th>
                </tr>
              </thead>
              <tbody>
                {report.rejectedMediaUrls.map((url, index) => (
                  <tr key={`${index}-${url}`} className="border-t border-ds-line">
                    <td className="py-1 pr-3 break-all">{url}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Disclosure>
      ) : null}
    </div>
  );
}

const ROW_REASONS: Readonly<Record<string, string>> = {
  invalid_content: "The text, name or star rating could not be used.",
  product_unmatched: "The row names no product.",
  shared_source_review: "Different review IDs from this app point to the same review.",
};

function ImportRowsTable(props: {
  readonly id: string;
  readonly title: string;
  readonly rows: readonly { readonly rowIndex: number; readonly reason: string }[];
}) {
  if (props.rows.length === 0) return null;
  return (
    <div data-import-table={props.id} aria-label={props.title}>
      {" "}
      <div className="mt-2 overflow-x-auto">
        <table className="w-full text-left text-sm tabular-nums">
          <thead className="text-xs text-ds-muted">
            <tr>
              <th className="w-14 whitespace-nowrap py-1 pr-3 font-medium">Row</th>
              <th className="py-1 pr-3 font-medium">Why it was left out</th>
            </tr>
          </thead>
          <tbody>
            {props.rows.map((row) => (
              <tr key={`${row.rowIndex}-${row.reason}`} className="border-t border-ds-line">
                <td className="py-1 pr-3">{row.rowIndex + 1}</td>
                <td title={row.reason} className="py-1 pr-3 [overflow-wrap:anywhere]">
                  {ROW_REASONS[row.reason] ?? row.reason.replaceAll("_", " ")}{" "}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

/** Hands out read ids so only the newest file read may fill the import box. */
export function createReadGate() {
  let latest = 0;
  return {
    begin: () => ++latest,
    /** Makes every read already in flight obsolete (the person pasted instead). */
    supersede: () => void ++latest,
    isCurrent: (id: number) => id === latest,
  };
}

export function canRunImport(state: {
  readonly hasFormat: boolean;
  readonly payload: string;
  readonly reading: boolean;
  readonly fileError: string | null;
}): boolean {
  return (
    state.hasFormat && state.payload.trim().length > 0 && !state.reading && state.fileError === null
  );
}

function importFormatLabel(format: AdminImportFormat): string {
  return IMPORT_FORMAT_OPTIONS.find((option) => option.format === format)?.label ?? format;
}

function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function parseCsvHeader(text: string): ReadonlySet<string> {
  const cleaned = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const firstLine = cleaned.split(/\r?\n/).find((line) => line.trim().length > 0) ?? "";
  const headers: string[] = [];
  let field = "";
  let inQuotes = false;
  for (let i = 0; i < firstLine.length; i += 1) {
    const ch = firstLine[i]!;
    if (inQuotes) {
      if (ch === '"' && firstLine[i + 1] === '"') {
        field += '"';
        i += 1;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      headers.push(field.trim().toLowerCase());
      field = "";
    } else {
      field += ch;
    }
  }
  headers.push(field.trim().toLowerCase());
  return new Set(headers.filter((h) => h.length > 0).map((h) => h.replaceAll(" ", "_")));
}

export function detectImportFormat(text: string, fileName?: string): AdminImportFormat | undefined {
  const trimmed = text.trimStart();
  if (fileName?.toLowerCase().endsWith(".xml") || trimmed.startsWith("<")) {
    return "powerreviews_xml";
  }
  if (!trimmed) return undefined;
  const headers = parseCsvHeader(trimmed);
  if (headers.has("page_id") || (headers.has("headline") && headers.has("comments"))) {
    return "powerreviews_csv";
  }
  if (
    headers.has("review_score") ||
    headers.has("review_content") ||
    headers.has("comment_content") ||
    headers.has("published_image_url")
  ) {
    return "yotpo";
  }
  if (
    headers.has("datecreated") ||
    headers.has("isverifiedbuyer") ||
    (headers.has("reviewid") && headers.has("replyispublic"))
  ) {
    return "okendo";
  }
  if (headers.has("consumer_name") || headers.has("consumer_email")) {
    return "trustpilot";
  }
  if (
    headers.has("picture_urls") ||
    headers.has("curated") ||
    (headers.has("review_date") && headers.has("reviewer_name"))
  ) {
    return "judgeme";
  }
  if (
    headers.has("store_review_id") ||
    headers.has("product_review_id") ||
    (headers.has("branch") && headers.has("rating") && headers.has("review"))
  ) {
    return "reviewsio";
  }
  if (
    headers.has("public_reply") ||
    headers.has("replied_at") ||
    headers.has("public_reply_created_at")
  ) {
    return "klaviyo";
  }
  if (
    headers.has("merchant_reply") ||
    (headers.has("customer_name") && headers.has("customer_email"))
  ) {
    return "junip";
  }
  if (headers.has("nickname") && (headers.has("img") || headers.has("verified_purchase"))) {
    return "loox";
  }
  return undefined;
}

const pictureCount = (n: number) =>
  ["No", "One", "Two", "Three", "Four", "Five", "Six", "Seven", "Eight", "Nine", "Ten"][n] ?? n;

function PictureResult({ added, omitted }: { added: number; omitted: number }) {
  return (
    <>
      {omitted > 0 ? (
        <TriangleAlert aria-hidden className="mr-2 inline size-4 text-ds-warning" />
      ) : null}
      <strong>
        {pictureCount(added)} {added === 1 ? "picture" : "pictures"} copied.{" "}
        {omitted > 0
          ? pictureCount(omitted) + (omitted === 1 ? " was" : " were") + " left out."
          : null}
      </strong>{" "}
      The imported review text is saved.
    </>
  );
}

/** The previous run finished every part, but the server returned no counts. */
const allCompleted = (rows: number): Omit<ImportOutcome, "pictures"> => ({
  batchId: null,
  previouslyCompletedRows: rows,
  counts: {
    total: 0,
    created: 0,
    publishedOnImport: 0,
    queuedForModeration: 0,
    merged: 0,
    remoderationOpened: 0,
    tombstoneSkipped: 0,
    unmapped: 0,
    conflicts: 0,
  },
  unmapped: [],
  conflicts: [],
  rejectedMediaUrls: [],
});

/** The conflicts panel sits below the import form; the import result links to it. */
function showConflicts() {
  const panel = document.getElementById(REMODERATION_ANCHOR);
  panel?.scrollIntoView?.({ block: "start", behavior: "smooth" });
  panel?.focus();
}

/** The rest of a file goes up from this tab, so closing it would stop the import halfway. */
const askBeforeLeaving = (event: BeforeUnloadEvent) => event.preventDefault();

function ImportersTab() {
  const { client, navigate, notify } = useStudio();
  const { role, locked } = useLeadOnly();
  const openConflicts = useSetupCounts()?.openRemoderationItems ?? 0;
  const history = useResource("listImports", () => client.listImports());
  const time = useStoreTime();
  const store = importJobStore(client);
  const job = useImportJob(store);
  const [previousReport, setPreviousReport] = useState<Omit<
    Extract<ImportJob, { status: "finished" }>,
    "pictureSource"
  > | null>(null);
  const forget = () => {
    if (job.status === "finished") {
      const { format, rowsInFile, report, completedAt } = job;
      setPreviousReport({
        status: "finished",
        format,
        rowsInFile,
        report,
        ...(completedAt ? { completedAt } : {}),
      });
    }
    store.set({ status: "idle" });
  };
  const [format, setFormat] = useState<AdminImportFormat | undefined>(undefined);
  const [formatSource, setFormatSource] = useState<"manual" | "detected" | null>(null);
  const [payload, setPayload] = useState("");
  /** Set for a CSV over 20 MB; `payload` then holds only its first records. */
  const [large, setLarge] = useState<LargeCsv | null>(null);
  /** Original file Blob when chosen from disk, so BOM/raw bytes hash identically at any size. */
  const [sourceFile, setSourceFile] = useState<Blob | null>(null);
  const [confirmPublicReplies, setConfirmPublicReplies] = useState(false);
  const [fileInfo, setFileInfo] = useState<{ readonly name: string; readonly size: number } | null>(
    null,
  );
  const [fileError, setFileError] = useState<string | null>(null);
  const [pasteOpen, setPasteOpen] = useState(false);
  const [dragging, setDragging] = useState(false);
  const formRef = useRef<HTMLDivElement | null>(null);
  const backToForm = useRef(false);
  useEffect(() => {
    if (job.status !== "idle" || !backToForm.current) return;
    backToForm.current = false;
    formRef.current?.querySelector("button")?.focus();
  }, [job.status]);
  useEffect(() => store.openPage(), [store]);
  const [keptFormat, setKeptFormat] = useState<AdminImportFormat | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const run = useAction(
    async (
      source: AdminImportFormat,
      text: string | LargeCsv,
      publicReplies: boolean,
      rawFile?: Blob | null,
    ) => {
      const isXml = source === "powerreviews_xml" && typeof text === "string";
      const total = isXml ? 0 : typeof text === "string" ? countCsvRows(text) : text.rows;
      const file = { format: source, rowsInFile: isXml ? null : total };
      let rowsDone = 0;
      const before = store.get();
      setPreviousReport(null);
      const signal = store.begin();
      const mayLeave = () => window.removeEventListener("beforeunload", askBeforeLeaving);
      store.set({ status: "running", ...file, rowsDone });
      window.addEventListener("beforeunload", askBeforeLeaving);
      signal.addEventListener("abort", mayLeave);
      try {
        let imported: Omit<ImportOutcome, "pictures">;
        let ranBefore: unknown = null;
        /** Read once, when a part turns out to be done already. A failed read only costs its report. */
        let earlierRuns: Promise<readonly AdminImportHistoryEntry[]> | null = null;
        const fileId = isXml ? undefined : await hashCsvFile(rawFile ?? text, signal);
        try {
          imported = await importParts(
            isXml ? [{ payload: text, rows: 0 }] : csvParts(text, PART_ROWS, undefined, fileId),
            ({ payload: rows, part }) =>
              client.runImport({
                format: source,
                payload: rows,
                ...(part ? { part } : {}),
                ...(publicReplies ? { confirmPublicReplies: true } : {}),
              }),
            (done) => {
              rowsDone = done;
              store.set({ status: "running", ...file, rowsDone });
            },
            signal,
            async (part, partPayload) => {
              earlierRuns ??= client.listImports(fileId ? { fileId } : undefined).catch(() => []);
              const earlierHistory = await earlierRuns;
              const needsHash =
                source !== "powerreviews_xml" &&
                earlierHistory.some((entry) => entry.fileHash !== undefined);
              const batchHash = needsHash ? await partBatchHash(source, partPayload, part) : null;
              return findCompletedPart(earlierHistory, IMPORT_SOURCE[source], part, batchHash);
            },
          );
        } catch (error) {
          if (isXml || !importedBefore(error)) throw error;
          imported = allCompleted(total);
          ranBefore = error;
        }
        // An earlier run may have ended before copying pictures.
        const mayHavePictures =
          !isXml &&
          ((imported.counts.mediaNotImported ?? 0) > 0 ||
            imported.counts.merged > 0 ||
            (imported.previouslyCompletedRows ?? 0) > 0);
        if (ranBefore !== null && !mayHavePictures) throw ranBefore;
        const report: ImportOutcome = { ...imported, pictures: null };
        store.set({
          status: "finished",
          completedAt: new Date().toISOString(),
          ...file,
          report,
          ...(mayHavePictures ? { pictureSource: text } : {}),
        });
        return report;
      } catch (error) {
        if (signal.aborted || importedBefore(error)) store.set({ status: "idle" });
        else if (rowsDone > 0) store.set({ status: "stopped", ...file, rowsDone });
        else store.set(before.status === "stopped" ? before : { status: "idle" });
        throw error;
      } finally {
        mayLeave();
      }
    },
    {
      onSuccess: (report) => {
        const hasEarlierParts = (report.previouslyCompletedRows ?? 0) > 0;
        if (report.counts.total > 0 || hasEarlierParts) startOver();
        if (store.isPageOpen() || !format) return;
        const { title, summary } = describeImport(report, sourceVendor(format), null);
        const { created, merged } = report.counts;
        notify({
          tone:
            !hasEarlierParts &&
            !report.counts.conflicts &&
            (created > 0 || (report.pictures?.added ?? 0) > 0)
              ? "ok"
              : "warn",
          title,
          description:
            created + merged > 0 || hasEarlierParts
              ? summary
              : "Open Import under Catalog & feeds to see the reasons.",
        });
      },
    },
  );

  const copy = useAction(
    async () => {
      if (job.status !== "finished" || !job.pictureSource || store.get() !== job) return;
      const signal = store.begin();
      const progress = (rowsDone: number, picturesAdded: number) =>
        store.set({
          status: "running",
          format: job.format,
          rowsInFile: job.rowsInFile,
          rowsDone,
          picturesAdded,
        });
      progress(0, 0);
      window.addEventListener("beforeunload", askBeforeLeaving);
      try {
        const result = await copyPictures(
          job.pictureSource,
          ({ payload }, from) => client.copyImportPictures({ format: job.format, payload, from }),
          progress,
          signal,
        );
        if (signal.aborted) return;
        const previous = job.report.pictures;
        const pictures = { ...result, added: (previous?.added ?? 0) + result.added };
        store.set({
          status: "finished",
          ...(job.completedAt ? { completedAt: job.completedAt } : {}),
          format: job.format,
          rowsInFile: job.rowsInFile,
          report: { ...job.report, pictures },
          ...(result.ended !== "unsupported" && !gotEverything(result)
            ? { pictureSource: job.pictureSource }
            : {}),
        });
        if (job.report.batchId === null && pictures.added === 0 && gotEverything(pictures))
          notify({ tone: "warn", title: "This file is already imported" });
      } catch (error) {
        if (!signal.aborted) {
          store.set(job);
          throw error;
        }
      } finally {
        window.removeEventListener("beforeunload", askBeforeLeaving);
      }
    },
    { invalidate: false },
  );
  const [reading, setReading] = useState(false);
  const [gate] = useState(createReadGate);

  const loadFile = async (file: File) => {
    const generation = gate.begin();
    forget();
    setKeptFormat(null);
    setPayload("");
    setLarge(null);
    setSourceFile(null);
    setFileInfo(null);
    const megabytes = maxImportMegabytes(file.name);
    if (file.size > megabytes * 1024 * 1024) {
      setReading(false);
      setFileError(
        `That file is larger than ${megabytes} MB. Split it into smaller files and import them one at a time.`,
      );
      return;
    }
    setFileError(null);
    setReading(true);
    try {
      // A large CSV is never one string: keep the file, its row count and its first records.
      const big = !isXmlName(file.name) && file.size > IN_MEMORY_CSV_BYTES;
      const text = big ? await readCsvHead(file) : await file.text();
      const rows = big ? await countCsvRowsInBlob(file) : 0;
      if (!gate.isCurrent(generation)) return;
      setFileInfo({ name: file.name, size: file.size });
      setSourceFile(isXmlName(file.name) ? null : file);
      setLarge(big ? { file, rows, head: text } : null);
      setPayload(text);
      if (formatSource !== "manual") {
        const detected = detectImportFormat(text, file.name);
        if (detected) {
          setFormat(detected);
          setFormatSource("detected");
        }
      }
    } catch {
      if (!gate.isCurrent(generation)) return;
      setFileError("That file could not be read. Choose it again or paste its contents.");
    } finally {
      if (gate.isCurrent(generation)) setReading(false);
    }
  };

  const onFile = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.currentTarget.files?.[0];
    if (file) void loadFile(file);
  };

  const onDrop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    setDragging(false);
    const file = event.dataTransfer.files?.[0];
    if (file) void loadFile(file);
  };

  const clearFile = () => {
    gate.supersede();
    setReading(false);
    setFileInfo(null);
    setFileError(null);
    setKeptFormat(null);
    setPayload("");
    setLarge(null);
    setSourceFile(null);
    if (formatSource === "detected") {
      setFormat(undefined);
      setFormatSource(null);
    }
    if (fileInputRef.current) fileInputRef.current.value = "";
  };

  const startOver = () => {
    clearFile();
    setFormat(undefined);
    setFormatSource(null);
    setPasteOpen(false);
    setConfirmPublicReplies(false);
  };

  const detected = useMemo(() => detectImportFormat(payload, fileInfo?.name), [payload, fileInfo]);
  const rowsInFile = useMemo(
    () =>
      large
        ? large.rows
        : payload === "" || detected === "powerreviews_xml"
          ? null
          : countCsvRows(payload),
    [payload, detected, large],
  );
  const headRows = useMemo(() => (large ? countCsvRows(large.head) : 0), [large]);
  const otherApp = format && detected && detected !== format && keptFormat !== format && detected;

  if (job.status === "running") return <ImportProgress {...job} />;
  const last = job.status === "finished" ? job : job.status === "idle" ? previousReport : null;
  const conflictsOpen = openConflicts > 0 || (last?.report.counts.remoderationOpened ?? 0) > 0;
  const result =
    last && (last.report.counts.total > 0 || (last.report.previouslyCompletedRows ?? 0) > 0) ? (
      <ImportResult
        details={<ImportDetailTables report={last.report} />}
        date={last.completedAt ? time(last.completedAt) : undefined}
        {...last}
        onSeePublished={() => navigate("reviews", { tab: "published" })}
        onSeeQueue={() => navigate("reviews", { tab: "queue" })}
        onResolveConflicts={showConflicts}
        onAgain={() => {
          backToForm.current = true;
          startOver();
          setPreviousReport(null);
          store.set({ status: "idle" });
        }}
      />
    ) : null;

  const ready =
    canRunImport({ hasFormat: format !== undefined, payload, reading, fileError }) && !otherApp;
  const formatHint =
    format && formatSource === "detected"
      ? `Detected ${importFormatLabel(format)} from file header. Change if needed.`
      : "Pick the app your CSV or XML export came from.";

  return (
    <div className="grid min-w-0 items-start gap-6 lg:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
      {job.status === "finished" &&
      job.report.pictures &&
      job.report.pictures.ended !== "unsupported" ? (
        <p
          className="lg:col-span-2 rounded-ds-md border border-ds-line bg-ds-subtle p-3 text-sm"
          role="status"
        >
          <PictureResult
            added={job.report.pictures.added}
            omitted={job.report.pictures.refused + job.report.pictures.failed}
          />
        </p>
      ) : null}
      <div className="min-w-0 space-y-3">
        <SectionCard
          title="Import reviews from another app"
          description="Importing the same file twice does not create duplicates."
          badge={<RoleBadge role={role} />}
        >
          {locked ? <LeadOnlyNotice /> : null}
          <div ref={formRef} className="min-w-0" data-import-format-select="">
            <Field label="Source app" hint={formatHint}>
              {(id) => (
                <SourceAppSelect
                  id={id}
                  value={format}
                  onChange={(next) => {
                    forget();
                    setFormat(next);
                    setFormatSource("manual");
                  }}
                />
              )}
            </Field>
          </div>

          <Field label="Export file" error={fileError}>
            {(id) => (
              <div
                data-import-dropzone=""
                onDragOver={(event) => {
                  event.preventDefault();
                  setDragging(true);
                }}
                onDragLeave={() => setDragging(false)}
                onDrop={onDrop}
                className={`min-w-0 rounded-ds-md border border-dashed px-4 py-5 transition-colors ${
                  dragging
                    ? "border-ds-accent bg-ds-hover"
                    : "border-ds-line-strong bg-ds-subtle hover:border-ds-muted"
                }`}
              >
                <input
                  ref={fileInputRef}
                  id={id}
                  type="file"
                  accept=".csv,.xml,text/csv,application/xml"
                  className="sr-only"
                  onChange={onFile}
                />
                {fileInfo ? (
                  <div className="flex min-w-0 flex-col items-center gap-2 text-center">
                    <div className="min-w-0 max-w-full">
                      <div className="min-w-0">
                        <p className="truncate text-sm font-medium text-ds-foreground">
                          {fileInfo.name}
                        </p>
                        <p className="text-xs text-ds-muted tabular-nums">
                          {formatFileSize(fileInfo.size)} · Stays in your browser until you check
                          against the store or run the import.
                          {rowsInFile === null
                            ? ""
                            : ` · ${rowsInFile.toLocaleString("en-US")} ${rowsInFile === 1 ? "row" : "rows"}`}
                        </p>
                      </div>
                    </div>
                    <div className="flex items-center gap-2">
                      <Button
                        type="button"
                        size="sm"
                        variant="secondary"
                        onClick={() => fileInputRef.current?.click()}
                      >
                        Change file
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        aria-label="Clear selected file"
                        onClick={() => {
                          forget();
                          clearFile();
                        }}
                      >
                        <X aria-hidden="true" className="size-4" />
                      </Button>
                    </div>
                  </div>
                ) : (
                  <label
                    htmlFor={id}
                    className="flex cursor-pointer flex-col items-center gap-1.5 text-center"
                  >
                    <Upload aria-hidden="true" className="size-4 text-ds-muted" />
                    <span className="text-sm font-medium text-ds-foreground">
                      Drop a CSV or XML file, or browse
                    </span>
                    <span className="text-xs text-ds-muted">
                      Up to 150 MB, or 5 MB for XML. Stays in your browser until you check against
                      the store or run the import.
                    </span>
                  </label>
                )}
              </div>
            )}
          </Field>

          <div>
            {pasteOpen ? (
              <div className="mt-2">
                <Field
                  label="Paste file contents"
                  hint="Paste the exported CSV or XML rows directly."
                >
                  {(id) => (
                    <textarea
                      id={id}
                      rows={6}
                      value={payload}
                      onChange={(event) => {
                        const next = event.currentTarget.value;
                        gate.supersede();
                        forget();
                        setKeptFormat(null);
                        setReading(false);
                        setFileError(null);
                        setFileInfo(null);
                        setLarge(null);
                        setSourceFile(null);
                        setPayload(next);
                        if (formatSource !== "manual") {
                          const pasted = detectImportFormat(next);
                          if (pasted) {
                            setFormat(pasted);
                            setFormatSource("detected");
                          }
                        }
                      }}
                      className={`${inputClass} font-mono text-xs`}
                    />
                  )}
                </Field>
              </div>
            ) : null}
          </div>

          {format && otherApp ? (
            <div
              role="alert"
              data-import-mismatch=""
              className="min-w-0 space-y-2 rounded-ds-md border border-ds-line bg-ds-subtle px-4 py-3 text-sm"
            >
              <p className="font-medium text-ds-foreground">
                This looks like a file from {sourceVendor(otherApp)}, not {sourceVendor(format)}.
              </p>
              <p className="text-ds-muted">
                With the wrong app, reviews can end up on the wrong product or come in twice.
              </p>
              <ButtonRow>
                <Button
                  size="sm"
                  variant="secondary"
                  onClick={() => {
                    forget();
                    setFormat(otherApp);
                    setFormatSource("detected");
                  }}
                >
                  Use {sourceVendor(otherApp)}
                </Button>
                <Button size="sm" variant="ghost" onClick={() => setKeptFormat(format)}>
                  Keep {sourceVendor(format)}
                </Button>
              </ButtonRow>
            </div>
          ) : null}

          {job.status === "stopped" && job.rowsInFile !== null ? (
            <p role="alert" className="text-sm text-ds-foreground">
              The import stopped after {job.rowsDone.toLocaleString("en-US")} of{" "}
              {job.rowsInFile.toLocaleString("en-US")} rows. Run the same file again and it goes on
              from there.
            </p>
          ) : null}

          <ButtonRow>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              aria-expanded={pasteOpen}
              onClick={() => setPasteOpen((open) => !open)}
            >
              {pasteOpen ? "Hide paste box" : "Paste instead"}
            </Button>

            {!ready ? (
              <span className="text-xs text-ds-muted">
                {reading
                  ? "Reading the file…"
                  : otherApp
                    ? "Choose which app the file is from."
                    : "Choose a source app and add a file to run."}
              </span>
            ) : null}
          </ButtonRow>
        </SectionCard>
        {job.status === "finished" && !result ? (
          <p role="alert" className="text-sm text-ds-danger">
            No reviews were found in the file. Check that the source app is right and that the first
            line still has the original column names. Then you can run the same file again.
          </p>
        ) : null}
      </div>
      <div className="min-w-0 space-y-3">
        {result ?? (
          <SectionCard title="Last import">
            <p className="text-sm text-ds-muted">
              Results and skipped rows will appear here after you run an import.
            </p>
          </SectionCard>
        )}
        <div className="min-w-0 space-y-2">
          <ResourceView resource={history} label="import history">
            {(rows) =>
              rows.length ? (
                <DataTable
                  label="Import history"
                  rows={rows}
                  rowId={(r) => r.batchId}
                  columns={[
                    {
                      id: "source",
                      label: "Source",
                      phone: "primary",
                      cell: (r) => IMPORT_VENDORS[r.source],
                    },
                    {
                      id: "started",
                      label: "Started",
                      phone: "secondary",
                      cell: (r) => time(r.startedAt),
                    },
                    {
                      id: "status",
                      label: "Status",
                      phone: "value",
                      cell: (r) => (
                        <Badge tone={r.status === "failed" ? "err" : "neutral"}>
                          {r.status === "completed"
                            ? "Completed"
                            : r.status === "failed"
                              ? "Failed"
                              : "Running"}
                        </Badge>
                      ),
                    },
                  ]}
                />
              ) : (
                <p className="text-sm text-ds-muted">No imports yet.</p>
              )
            }
          </ResourceView>
          <Button variant="secondary" onClick={() => navigate("activity")}>
            Import history in Activity
          </Button>
        </div>
      </div>
      <div className="min-w-0 space-y-3 lg:col-span-2">
        {" "}
        {!otherApp && payload.trim() && canCheck(format) ? (
          <>
            {large ? (
              <p className="text-xs text-ds-muted" data-import-large="">
                This file is large, so the file check below covers its first{" "}
                {headRows.toLocaleString("en-US")} of {large.rows.toLocaleString("en-US")} rows.
                Check against store and Run import read every row.
              </p>
            ) : null}
            <FileCheck source={format} text={payload} />
            {ready && (
              <ServerPreview
                client={client}
                format={format}
                payload={large ?? payload}
                confirmPublicReplies={confirmPublicReplies}
              />
            )}
          </>
        ) : (
          <p className="text-xs text-ds-muted">
            Check ratings, dates and publication status in the source file before importing.
          </p>
        )}
        <p className="text-xs text-ds-muted">
          Star ratings and dates stay as they are in the file. Reviews that were not live in the
          other app wait for your decision.
        </p>
        {format !== "powerreviews_xml" ? (
          <label className="flex min-w-0 items-start gap-2 text-[0.8125rem] leading-[1.125rem] text-ds-foreground">
            <Checkbox
              checked={confirmPublicReplies}
              data-confirm-public-replies=""
              onCheckedChange={(checked) => setConfirmPublicReplies(checked === true)}
            />
            <span>
              Publish merchant replies from this file on the storefront (confirm replies without an
              explicit visibility column are public)
            </span>
          </label>
        ) : null}
        <Button
          variant="secondary"
          disabled={!ready || run.disabled || locked}
          onClick={() => {
            if (format) void run.run(format, large ?? payload, confirmPublicReplies, sourceFile);
          }}
        >
          Run import
        </Button>
      </div>
      {conflictsOpen ? (
        <div className="min-w-0 lg:col-span-2">
          <RemoderationPanel />
        </div>
      ) : null}
      {job.status === "finished" &&
      job.report.pictures?.ended !== "unsupported" &&
      (job.report.pictures || job.pictureSource) ? (
        <div className="lg:col-span-2">
          <SectionCard
            title="Copy pictures"
            description="This action covers the whole import batch."
          >
            {job.report.pictures ? (
              <dl className="divide-y divide-ds-line text-sm">
                {[
                  ["Copied", job.report.pictures.added],
                  ["Skipped by the provider", job.report.pictures.refused],
                  ["Could not be copied", job.report.pictures.failed],
                ].map(([label, value]) => (
                  <div key={label} className="flex justify-between py-2">
                    <dt>{label}</dt>
                    <dd>{value}</dd>
                  </div>
                ))}
              </dl>
            ) : null}
            {job.pictureSource ? (
              <Button
                variant="secondary"
                disabled={copy.disabled || locked}
                onClick={() => void copy.run()}
              >
                Copy pictures
              </Button>
            ) : null}
            <InlineError error={copy.error} />
          </SectionCard>
        </div>
      ) : null}
    </div>
  );
}

export function memberRemovalNotice(result: { readonly removed: boolean }): {
  readonly tone: "ok" | "warn";
  readonly title: string;
  readonly description?: string;
} {
  return result.removed
    ? { tone: "ok", title: "Product removed from the group" }
    : {
        tone: "warn",
        title: "Product was not removed",
        description: "It is not in this group any more. The list has been refreshed.",
      };
}

function GroupProduct({
  member = false,
  id,
  products,
}: {
  id: string;
  member?: boolean;
  products: ReturnType<typeof useCatalogProducts>;
}) {
  const product =
    products.status === "ready" ? products.data.find((p) => p.productId === id) : undefined;
  const image =
    product &&
    "imageUrl" in product &&
    typeof product.imageUrl === "string" &&
    product.imageUrl.startsWith("https://")
      ? product.imageUrl
      : null;
  return (
    <div className="flex min-w-0 items-center gap-2">
      {image ? (
        <img
          src={image}
          alt=""
          referrerPolicy="no-referrer"
          className="size-8 rounded-ds-sm object-cover"
        />
      ) : null}
      <div className="min-w-0 [overflow-wrap:anywhere]">
        <span className="block font-normal">{product?.name || "Unnamed product"}</span>
        {member ? (
          <span className="block text-[13px] leading-[18px] text-ds-muted">Product ID · {id}</span>
        ) : null}
      </div>
    </div>
  );
}
function offerLabel(
  shares: readonly AdminProductGroupShare[],
  share: AdminProductGroupShare,
  direction: "incoming" | "outgoing",
) {
  const incoming = direction === "incoming";
  const name = incoming
    ? "ownerStoreName" in share && share.ownerStoreName
    : "targetStoreName" in share && share.targetStoreName;
  const storeId = incoming ? "ownerTenantId" : "targetTenantId";
  const stores = [...new Set(shares.map((item) => item[storeId]))];
  const fallback =
    incoming && stores.length === 1
      ? "Another store"
      : "Store " + (stores.indexOf(share[storeId]) + 1);
  const label = typeof name === "string" && name.trim() ? name.trim() : fallback;
  return label + " · Offer " + (shares.indexOf(share) + 1);
}
export function GroupCard(props: {
  mode?: "details" | "sharing";
  readonly onClose?: () => void;
  readonly group: ProductGroup;
  readonly shares: readonly AdminProductGroupShare[];
  readonly onShare: (share: AdminProductGroupShare) => void;
  readonly onRevoked: (shareId: string) => void;
  readonly onDeleted?: () => void;
}) {
  const { client, notify } = useStudio();
  const { group } = props;
  const [title, setTitle] = useState(group.title);
  const [scope, setScope] = useState(group.scope);
  const save = useAction(client.upsertProductGroup.bind(client), { success: "Group saved" });
  const products = useCatalogProducts();
  const [sku, setSku] = useState("");
  const [adding, setAdding] = useState(false);
  const [targetTenantId, setTargetTenantId] = useState("");
  const [targetProductId, setTargetProductId] = useState("");
  const add = useAction(client.addProductGroupMember.bind(client), {
    success: "Product added to the group",
    onSuccess: () => {
      setSku("");
      setAdding(false);
    },
  });
  const remove = useAction(client.removeProductGroupMember.bind(client), {
    onSuccess: (result) => notify(memberRemovalNotice(result)),
  });
  const grant = useAction(client.createProductGroupShare.bind(client), {
    success: "Sharing granted",
    onSuccess: (share) => {
      props.onShare(share);
      setTargetProductId("");
    },
  });
  const revoke = useAction(client.revokeProductGroupShare.bind(client), {
    success: "Sharing revoked",
  });
  const deleteGroup = useAction(client.deleteGroup.bind(client), {
    success: "Group deleted",
    onSuccess: () => props.onDeleted?.(),
  });
  const formatTime = useStoreTime();

  const saveButton = (
    <Button
      variant="primary"
      disabled={
        !title.trim() || save.disabled || (title.trim() === group.title && scope === group.scope)
      }
      onClick={() => void save.run({ groupKey: group.groupKey, title: title.trim(), scope })}
    >
      Save group
    </Button>
  );
  const content = (
    <div className="min-w-0 space-y-3" data-group={group.groupKey}>
      {props.mode !== "sharing" ? (
        <>
          <Field label="Group name">
            {(id) => (
              <input
                id={id}
                className={inputClass}
                value={title}
                onChange={(e) => setTitle(e.target.value)}
              />
            )}
          </Field>
          <Field label="Short code" hint="Cannot be changed later.">
            {(id) => <input id={id} className={inputClass} value={group.groupKey} readOnly />}
          </Field>
          <Field label="Kind">
            {(id) => (
              <SelectField
                id={id}
                value={scope}
                options={SCOPE_OPTIONS}
                onValueChange={(v) => setScope(v as ProductGroupScope)}
              />
            )}
          </Field>
          <p className="text-[13px] leading-[18px] text-ds-dim">
            {group.productIds.length} {group.productIds.length === 1 ? "product" : "products"} ·{" "}
            {props.shares.length} shared with other stores
          </p>
          {products.status === "error" ? <InlineError error={products.error} /> : null}
          <ul className="divide-y divide-ds-line rounded-ds-md border border-ds-line">
            {group.productIds.map((productId) => (
              <li
                key={productId}
                className="grid min-w-0 grid-cols-[minmax(0,1fr)_auto] items-center gap-2 px-3 py-2 text-sm"
              >
                <GroupProduct member id={productId} products={products} />
                <Button
                  size="sm"
                  variant="ghost"
                  aria-label={`Remove ${catalogName(products, productId) ?? "product"} from ${group.title}`}
                  disabled={remove.disabled}
                  onClick={() => void remove.run(group.groupKey, productId)}
                >
                  <X aria-hidden className="size-4" />
                </Button>
              </li>
            ))}
            {group.productIds.length === 0 ? (
              <li className="text-sm text-ds-muted">No products in this group yet.</li>
            ) : null}
          </ul>
          {!adding && props.onClose ? (
            <Button variant="secondary" size="sm" onClick={() => setAdding(true)}>
              Add product
            </Button>
          ) : (
            <form
              className="flex min-w-0 flex-wrap items-end gap-2"
              onSubmit={(event) => {
                event.preventDefault();
                const skus = splitSkus(sku);
                if (skus.length > 0)
                  void add.run(group.groupKey, {
                    members: skus.map((productId) => ({ productId, role: "member" })),
                    preserveExistingRoles: true,
                  });
              }}
            >
              <div className="min-w-0 flex-1 basis-48">
                <Field label="Add products (SKUs)" hint="Separate several with commas.">
                  {(id) => (
                    <input
                      id={id}
                      value={sku}
                      onChange={(event) => setSku(event.currentTarget.value)}
                      className={inputClass}
                    />
                  )}
                </Field>
              </div>
              <Button
                type="submit"
                size="sm"
                variant="secondary"
                disabled={add.disabled || splitSkus(sku).length === 0}
              >
                Add product
              </Button>
            </form>
          )}
          {!props.onClose ? saveButton : null}{" "}
          <InlineError error={add.error ?? remove.error ?? save.error ?? deleteGroup.error} />
          <div className="border-t border-ds-line pt-3">
            <ConfirmAction
              label="Delete group"
              title={"Delete " + group.title + "?"}
              description="The group and its shares with other stores are removed. The products and their reviews stay. This cannot be undone."
              facts={{ Products: group.productIds.length }}
              disabled={deleteGroup.disabled}
              onConfirm={() => void deleteGroup.run(group.groupKey)}
            />
          </div>
        </>
      ) : null}
      {props.mode !== "details" ? (
        <>
          <section className="space-y-3 rounded-ds-md border border-ds-line p-4">
            <h3 className="text-sm font-medium">Share with another store</h3>
            <form
              className="grid min-w-0 gap-2 sm:grid-cols-[16rem_16rem] sm:max-lg:grid-cols-2"
              onSubmit={(event) => {
                event.preventDefault();
                void grant.run(group.groupKey, {
                  targetTenantId: targetTenantId.trim(),
                  targetProductId: targetProductId.trim(),
                });
              }}
            >
              <Field label="Other store ID">
                {(id) => (
                  <input
                    id={id}
                    value={targetTenantId}
                    onChange={(event) => setTargetTenantId(event.currentTarget.value)}
                    className={inputClass}
                  />
                )}
              </Field>
              <Field label="Their product SKU">
                {(id) => (
                  <input
                    id={id}
                    value={targetProductId}
                    onChange={(event) => setTargetProductId(event.currentTarget.value)}
                    className={inputClass}
                  />
                )}
              </Field>
              <p className="text-xs text-ds-muted sm:col-span-2">
                {group.title} · Shared reviews appear only after the receiving store accepts.
                Revoking the share does not remove the original reviews.
              </p>
              <div>
                <Button
                  type="submit"
                  size="sm"
                  variant="primary"
                  disabled={grant.disabled || !targetTenantId.trim() || !targetProductId.trim()}
                >
                  Send offer
                </Button>
              </div>
            </form>
            <InlineError error={grant.error} />
          </section>
          <section className="space-y-3 rounded-ds-md border border-ds-line p-4">
            <h3 className="text-sm font-medium">Outgoing shares</h3>
            {props.shares.length ? (
              <DataTable
                label="Outgoing shares"
                rows={props.shares}
                rowId={(share) => share.id}
                columns={[
                  {
                    id: "store",
                    label: "Store",
                    phone: "primary",
                    cell: (share) => offerLabel(props.shares, share, "outgoing"),
                  },
                  {
                    id: "product",
                    label: "Their product",
                    phone: "secondary",
                    cell: (share) => share.targetProductId,
                  },
                  {
                    id: "status",
                    label: "Status",
                    phone: "value",
                    cell: (share) => (
                      <Badge
                        tone={
                          share.status === "accepted"
                            ? "ok"
                            : share.status === "pending"
                              ? "warn"
                              : "neutral"
                        }
                      >
                        {share.status === "accepted"
                          ? "Accepted"
                          : share.status === "revoked"
                            ? "Revoked"
                            : "Pending"}
                      </Badge>
                    ),
                  },
                  {
                    id: "actions",
                    label: "",
                    phone: "extra",
                    cell: (share) =>
                      share.status === "revoked" ? null : (
                        <ConfirmAction
                          label="Revoke"
                          triggerVariant="ghost"
                          title={"Revoke sharing for " + group.title + "?"}
                          description={
                            "Stop sharing with " +
                            offerLabel(props.shares, share, "outgoing") +
                            ". Offered " +
                            formatTime(share.createdAt) +
                            "."
                          }
                          disabled={revoke.disabled}
                          onConfirm={async () => {
                            const done = await revoke.run(group.groupKey, share.id);
                            if (done) props.onRevoked(share.id);
                          }}
                        />
                      ),
                  },
                ]}
              />
            ) : null}
            <p className="text-xs text-ds-muted">Only offers made in this session are listed.</p>
            <InlineError error={revoke.error} />
          </section>
        </>
      ) : null}
    </div>
  );
  return props.onClose ? (
    <SidePanel title={group.title} recordKey={group.id} footer={saveButton} onClose={props.onClose}>
      {content}
    </SidePanel>
  ) : (
    content
  );
}

/** Creating must never overwrite a group that already holds the key. */
export function buildGroupInput(form: {
  readonly groupKey: string;
  readonly scope: ProductGroupScope;
  readonly title: string;
  readonly members: string;
}): UpsertProductGroupInput {
  const skus = splitSkus(form.members);
  return {
    groupKey: form.groupKey,
    scope: form.scope,
    title: form.title.trim(),
    createOnly: true,
    ...(skus.length > 0
      ? { members: skus.map((productId) => ({ productId, role: "member" as const })) }
      : {}),
  };
}

function CreateGroupForm({ close }: { close: () => void }) {
  const { client } = useStudio();
  const [groupKey, setGroupKey] = useState("");
  const [scope, setScope] = useState<ProductGroupScope>("sku_family");
  const [title, setTitle] = useState("");
  const [choices, setChoices] = useState<({ id: string; name: string | null } | null)[]>([
    null,
    null,
  ]);
  const [extra, setExtra] = useState("");
  const members = [...choices.map((choice) => choice?.id), extra].filter(Boolean).join(",");
  const [touched, setTouched] = useState(false);
  const create = useAction(client.upsertProductGroup.bind(client), {
    success: "Product group saved",
    onSuccess: () => {
      close();
      setGroupKey("");
      setTitle("");
      setChoices([null, null]);
      setExtra("");
      setTouched(false);
    },
  });
  const suggested = title
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 48);
  const keyError = touched ? validateGroupKey(groupKey || suggested) : null;
  const titleError = touched && !title.trim() ? "Enter a name for this group." : null;
  return (
    <form
      className="flex min-h-full min-w-0 flex-col gap-3"
      onSubmit={(event) => {
        event.preventDefault();
        setTouched(true);
        if (validateGroupKey(groupKey || suggested) || !title.trim()) return;
        void create.run(
          buildGroupInput({ groupKey: groupKey || suggested, scope, title, members }),
        );
      }}
    >
      <Field label="Group name" error={titleError}>
        {(id) => (
          <input
            id={id}
            value={title}
            onChange={(event) => setTitle(event.currentTarget.value)}
            className={inputClass}
          />
        )}
      </Field>
      <SectionCard title="For developers">
        {" "}
        <Field
          label="Group key"
          hint="Letters, numbers and _ : . / - only, like season/winter. It cannot be changed later."
          error={keyError}
        >
          {(id) => (
            <input
              id={id}
              value={groupKey}
              placeholder={suggested}
              onChange={(event) => setGroupKey(event.currentTarget.value)}
              className={`${inputClass} font-mono text-xs`}
            />
          )}
        </Field>
        <Field label="Additional product IDs">
          {(id) => (
            <input
              id={id}
              className={inputClass}
              value={extra}
              onChange={(e) => setExtra(e.target.value)}
            />
          )}
        </Field>
      </SectionCard>
      <Field
        label="Type of group"
        hint="Product family, Bundle, Regional store or Sister storefront."
      >
        {(id) => (
          <SelectField
            id={id}
            options={SCOPE_OPTIONS}
            value={scope}
            onValueChange={(value) => setScope(value as ProductGroupScope)}
          />
        )}
      </Field>
      {choices.map((value, n) => (
        <Field key={n} label={n ? "Second product" : "First product"}>
          {(id) => (
            <ProductPicker
              id={id}
              value={value}
              pageReviews={[]}
              placeholder="Choose a product"
              onChange={(p) => setChoices((old) => old.map((c, i) => (i === n ? p : c)))}
            />
          )}
        </Field>
      ))}
      <div className="mt-auto border-t border-ds-line pt-3">
        <ButtonRow>
          <Button type="submit" variant="primary" disabled={create.disabled}>
            {create.pending ? "Saving…" : "Create group"}
          </Button>
          <Button type="button" disabled={create.pending} onClick={close}>
            Cancel
          </Button>
        </ButtonRow>
        <InlineError error={create.error} />
      </div>
    </form>
  );
}

function IncomingShares({ outgoing }: { readonly outgoing: readonly AdminProductGroupShare[] }) {
  const products = useCatalogProducts();
  const { client } = useStudio();
  const resource = useResource(CATALOG_RESOURCE_KEYS.incomingShares, () =>
    client.listIncomingShares(),
  );
  const accept = useAction(client.acceptIncomingShare.bind(client), {
    success: "Sharing accepted",
  });
  const revoke = useAction(client.revokeIncomingShare.bind(client), { success: "Sharing revoked" });
  const formatTime = useStoreTime();
  return (
    <SectionCard
      title="Shared with another store"
      description="Another store’s reviews show only after you accept"
    >
      <ResourceView resource={resource} label="shared reviews">
        {(shares) => (
          <>
            {" "}
            {shares.length === 0 ? (
              <Empty
                title="No sharing offers."
                description="When another store offers to share reviews, it will appear here."
              />
            ) : (
              <DataTable
                label="Shared with another store"
                rows={shares}
                rowId={(r) => r.id}
                columns={[
                  {
                    id: "store",
                    label: "Store",
                    width: "40%",
                    phone: "primary",
                    cell: (r) => (
                      <span className="block truncate">{offerLabel(shares, r, "incoming")}</span>
                    ),
                    detail: (r) => "Offered " + formatTime(r.createdAt),
                  },
                  {
                    id: "product",
                    label: "Your product",
                    phone: "secondary",
                    cell: (r) => <GroupProduct id={r.targetProductId} products={products} />,
                  },
                  {
                    id: "status",
                    label: "Status",
                    phone: "value",
                    cell: (share) => (
                      <Badge
                        tone={
                          share.status === "accepted"
                            ? "ok"
                            : share.status === "revoked"
                              ? "neutral"
                              : "warn"
                        }
                      >
                        {share.status === "accepted"
                          ? "Accepted"
                          : share.status === "revoked"
                            ? "Revoked"
                            : "Waiting for you"}
                      </Badge>
                    ),
                  },
                  {
                    id: "actions",
                    label: "",
                    width: "6rem",
                    align: "right",
                    phone: "extra",
                    cell: (share) => (
                      <div className="flex justify-end">
                        {share.status === "pending" ? (
                          <Button
                            size="sm"
                            variant="secondary"
                            disabled={accept.disabled}
                            onClick={() => void accept.run(share.id)}
                          >
                            Accept
                          </Button>
                        ) : null}
                        {share.status === "accepted" ? (
                          <ConfirmAction
                            label="Stop"
                            triggerVariant="ghost"
                            title={
                              "Stop sharing for " +
                              (catalogName(products, share.targetProductId) ?? "this product") +
                              "?"
                            }
                            description={
                              "Reviews from " +
                              offerLabel(shares, share, "incoming") +
                              " will stop appearing on this product immediately. The original reviews stay in the other store."
                            }
                            disabled={revoke.disabled}
                            onConfirm={() => void revoke.run(share.id)}
                          />
                        ) : null}
                      </div>
                    ),
                  },
                ]}
              />
            )}
            {shares.length || outgoing.length ? (
              <TechnicalDetails label="More">
                {shares.map((share) => (
                  <div key={share.id} className="space-y-2">
                    <p className="text-sm font-medium">
                      {offerLabel(shares, share, "incoming")} ·{" "}
                      {catalogName(products, share.targetProductId) ?? "Product not known"}
                    </p>
                    {share.status === "pending" ? (
                      <ConfirmAction
                        label="Decline"
                        title={
                          "Decline sharing for " +
                          (catalogName(products, share.targetProductId) ?? "this product") +
                          "?"
                        }
                        description={
                          "This ends the offer from " +
                          offerLabel(shares, share, "incoming") +
                          " without sharing reviews."
                        }
                        disabled={revoke.disabled}
                        onConfirm={() => void revoke.run(share.id)}
                      />
                    ) : null}
                    <p className="text-xs text-ds-muted">Source store ID</p>
                    <Mono>{share.ownerTenantId}</Mono>
                    <p className="text-xs text-ds-muted">Product ID</p>
                    <Mono>{share.targetProductId}</Mono>
                    <p className="text-xs text-ds-muted">Share ID</p>
                    <Mono>{share.id}</Mono>
                  </div>
                ))}
                {outgoing.map((share) => (
                  <p key={share.id}>
                    {offerLabel(outgoing, share, "outgoing")} · <Mono>{share.targetTenantId}</Mono>{" "}
                    · {formatTime(share.createdAt)}
                  </p>
                ))}
              </TechnicalDetails>
            ) : null}
          </>
        )}
      </ResourceView>
      <InlineError error={accept.error ?? revoke.error} />
    </SectionCard>
  );
}

function GroupsTab() {
  const [sharing, setSharing] = useState<string | null>(null);
  const { client } = useStudio();
  const groups = useResource(CATALOG_RESOURCE_KEYS.productGroups, () => client.listProductGroups());
  const [selected, setSelected] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [shares, setShares] = useState<readonly AdminProductGroupShare[]>([]);
  return (
    <>
      <PageActions>
        <Button
          onClick={() => {
            setSelected(null);
            setCreating(true);
          }}
        >
          New group
        </Button>
      </PageActions>
      <ResourceView resource={groups} label="product groups">
        {(list) => {
          const group = list.find((row) => row.id === selected);
          return (
            <>
              {list.length ? (
                <DataTable
                  label="Product groups"
                  rows={list}
                  rowId={(row) => row.id}
                  currentId={sharing ?? list[0]!.id}
                  onOpen={(row) => {
                    setCreating(false);
                    setSharing(row.id);
                    setSelected(row.id);
                  }}
                  columns={[
                    {
                      id: "name",
                      label: "Group",
                      width: "48%",
                      phone: "primary",
                      cell: (row) => row.title,
                    },
                    {
                      id: "type",
                      label: "Kind",
                      phone: "secondary",
                      cell: (row) => scopeLabel(row.scope),
                    },
                    {
                      id: "products",
                      label: "Products",
                      width: "15%",
                      align: "right",
                      phone: "value",
                      cell: (row) => row.productIds.length,
                    },
                    {
                      id: "reviews",
                      label: "Reviews",
                      width: "14%",
                      align: "right",
                      phone: "extra",
                      cell: () => "—",
                    },
                  ]}
                />
              ) : (
                <Empty
                  title="No product groups yet."
                  description="Create a group to share reviews between related products."
                />
              )}
              {group ? (
                <GroupCard
                  onClose={() => setSelected(null)}
                  onDeleted={() => {
                    setSelected(null);
                    setSharing(null);
                  }}
                  mode="details"
                  key={group.id}
                  group={group}
                  shares={shares.filter((share) => share.groupId === group.id)}
                  onShare={(share) => setShares((all) => [...all, share])}
                  onRevoked={(shareId) =>
                    setShares((all) =>
                      all.map((share) =>
                        share.id === shareId ? { ...share, status: "revoked" } : share,
                      ),
                    )
                  }
                />
              ) : selected ? (
                <p role="status">This product group is no longer available.</p>
              ) : null}
            </>
          );
        }}
      </ResourceView>
      <IncomingShares outgoing={shares} />
      {groups.status === "ready" && groups.data.length ? (
        <section className="space-y-3">
          {groups.data
            .filter((g) => g.id === (sharing ?? groups.data[0]!.id))
            .map((sharedGroup) => (
              <GroupCard
                mode="sharing"
                key={sharedGroup.id}
                group={sharedGroup}
                shares={shares.filter((share) => share.groupId === sharedGroup.id)}
                onShare={(share) => setShares((all) => [...all, share])}
                onRevoked={(shareId) =>
                  setShares((all) =>
                    all.map((share) =>
                      share.id === shareId ? { ...share, status: "revoked" } : share,
                    ),
                  )
                }
              />
            ))}
        </section>
      ) : null}
      {creating ? (
        <SidePanel title="New group" onClose={() => setCreating(false)}>
          <CreateGroupForm close={() => setCreating(false)} />
        </SidePanel>
      ) : null}
    </>
  );
}

function ShopChannel() {
  const [open, setOpen] = useState(false);
  return (
    <div
      role="row"
      className="flex items-center justify-between border-t border-ds-line py-3 text-sm"
    >
      <span>Shop app</span>
      <Button size="sm" variant="secondary" onClick={() => setOpen(true)}>
        Open
      </Button>
      {open ? (
        <SidePanel title="Shop app" onClose={() => setOpen(false)}>
          <ShopAppCard />
        </SidePanel>
      ) : null}
    </div>
  );
}
export function FeedTokenRevealContent(props: {
  readonly channel: SyndicationChannel;
  readonly url: string;
}) {
  return (
    <div className="min-w-0 space-y-3" data-feed-reveal="">
      <p
        role="alert"
        className="rounded-ds-md border border-ds-line bg-ds-accent-soft p-3 text-sm font-medium text-ds-foreground"
      >
        Copy this now. For your security it won't be shown again. The previous link keeps working
        for 7 days while you update your channel, then expires automatically.
      </p>
      <p className="text-sm">{CHANNEL_LABELS[props.channel]} feed address</p>
      <code className="block select-all break-all rounded-ds-sm border border-ds-line p-2">
        {props.url}
      </code>
    </div>
  );
}

export function FeedTokenRevealDialog(props: {
  readonly reveal: { readonly channel: SyndicationChannel; readonly url: string } | null;
  readonly onClose: () => void;
}) {
  const { reveal } = props;
  if (!reveal) return null;
  return (
    <OneTimeDialog
      key={reveal.url}
      title="New feed address"
      value={reveal.url}
      copyLabel="Copy link"
      description="Copy this address into your partner’s dashboard to start the feed."
      onDismiss={props.onClose}
    >
      <FeedTokenRevealContent channel={reveal.channel} url={reveal.url} />
    </OneTimeDialog>
  );
}

export function ChannelFeedCard(props: {
  readonly channel: SyndicationChannel;
  readonly status: SyndicationChannelStatus | undefined;
  readonly pull?: AdminSyndicationAnalytics["feeds"][number] | undefined;
  readonly rotating: boolean;
  readonly onRotate: () => void;
}) {
  const formatTime = useStoreTime(true);
  const { status } = props;
  return (
    <div
      role="row"
      className="grid min-w-0 items-center gap-3 border-b border-ds-line py-3 lg:grid-cols-[2fr_2fr_6rem]"
      data-feed-channel={props.channel}
    >
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-2 lg:grid lg:grid-cols-[minmax(0,1fr)_7rem]">
        <p className="text-sm font-medium">
          {CHANNEL_LABELS[props.channel]}
          <span className="block text-[13px] leading-[18px] font-normal text-ds-muted">
            {CHANNEL_HELP[props.channel]}
          </span>
        </p>
        <Badge tone={status?.configured ? "ok" : "idle"}>
          {status?.configured ? "Set up" : "Not set up"}
        </Badge>
      </div>

      <dl className="grid grid-cols-2 gap-2 text-sm">
        <div className="min-w-0">
          <dt className="text-xs text-ds-muted lg:sr-only">Reviews in last pull</dt>
          <dd className="tabular-nums lg:pr-3 lg:text-right">
            {props.pull?.reviewsLastPull?.toLocaleString("en-US") ?? "—"}
          </dd>
        </div>
        <div className="min-w-0">
          <dt className="text-xs text-ds-muted lg:sr-only">Last pulled</dt>
          <dd>
            {props.pull?.lastPulledAt
              ? formatTime(props.pull.lastPulledAt)
              : props.pull
                ? "Never"
                : "—"}
          </dd>
        </div>
      </dl>
      <div>
        {status?.configured ? (
          <ConfirmAction
            label="New link"
            confirmLabel="Replace link"
            confirmVariant="primary"
            title="Replace this feed link?"
            description={`The previous address works for 7 more days. Update the link in ${props.channel === "google_v2_4" ? "Google" : CHANNEL_LABELS[props.channel]} when the new one is ready.`}
            disabled={props.rotating}
            onConfirm={props.onRotate}
          />
        ) : (
          <Button
            size="sm"
            variant="secondary"
            disabled={props.rotating || !status}
            onClick={props.onRotate}
          >
            Set up
          </Button>
        )}
      </div>
    </div>
  );
}

export function GsrEligibilityCard(props: {
  readonly eligibility: GoogleSellerRatingsEligibility;
}) {
  const { eligibility } = props;
  const steps = eligibility.issues.map(gsrIssueCopy);
  return (
    <SectionCard
      title="Google store rating"
      badge={
        <Badge tone={eligibility.eligible ? "ok" : "warn"}>
          {eligibility.eligible ? "Eligible" : "Not yet eligible"}
        </Badge>
      }
    >
      <dl className="divide-y divide-ds-line">
        <div className="flex justify-between gap-2 py-1.5">
          <dt className="text-[13px] leading-[18px] text-ds-muted">Reviews, last 12 months</dt>
          <dd className="text-[13px] leading-[18px] tabular-nums">
            {eligibility.reviewCount12m.toLocaleString("en-US")} of {GSR_MIN_REVIEWS} needed
          </dd>
        </div>
        <div className="flex justify-between gap-2 py-1.5">
          <dt className="text-[13px] leading-[18px] text-ds-muted">Average</dt>
          <dd className="text-[13px] leading-[18px] tabular-nums">
            {eligibility.averageRating === null ? "—" : eligibility.averageRating.toFixed(2)}
          </dd>
        </div>
      </dl>
      <p className="text-[13px] leading-[18px] text-ds-dim">
        Keep the feed up to date. Google decides whether to show a store rating.
      </p>
      {eligibility.eligible ? (
        <p className="text-sm text-ds-muted">
          You meet Google's requirements. Connect Google Seller Ratings as a retail partner to start
          sending your reviews.
        </p>
      ) : (
        <div className="min-w-0 space-y-1 text-sm">
          <p className="font-medium">What to do next</p>
          <ul className="list-disc space-y-1 pl-5 text-ds-muted">
            {steps.map((step) => (
              <li key={step}>{step}</li>
            ))}
          </ul>
        </div>
      )}
    </SectionCard>
  );
}

export function gsrIssueCopy(issue: string): string {
  if (issue === "missing_merchant_domain") return "Add your store domain in Settings.";
  if (issue.startsWith("insufficient_reviews:"))
    return `Collect more reviews. Google needs at least ${GSR_MIN_REVIEWS} from the last 12 months.`;
  if (issue.startsWith("average_rating_below_minimum:"))
    return "Your average score is below Google's minimum. Keep collecting honest reviews from more customers.";
  if (issue.startsWith("invalid_timestamps:"))
    return "Some reviews have dates we could not read. Contact support.";
  if (issue.startsWith("missing_ratings:"))
    return "Some reviews are missing a score. Contact support.";
  return "Contact support about an unrecognised requirement.";
}

export type TargetFormState = {
  partner: RetailSyndicationPartner;
  channel: SyndicationChannel;
  transport: SyndicationTransport;
  /** A replacement URL. Blank when editing means "keep the saved endpoint". */
  endpointUrl: string;
  /** The saved endpoint, query redacted. Display only; it is never sent back. */
  savedEndpointUrl: string | null;
  hasCredential?: boolean;
  enabled: boolean;
  authHeaderName: string;
  partnerAccountId: string;
  /** A header credential, or for `sftp_direct` the private key text. */
  credential: string;
  /** `sftp_direct` only. The port is text so a half-typed number is not lost. */
  sftpHost?: string;
  sftpPort?: string;
  sftpUsername?: string;
  sftpRemotePath?: string;
  /** One OpenSSH line: `<type> <base64>`. The saved key is never shown, so an edit asks again. */
  sftpHostPublicKey?: string;
  sftpHostKeySha256?: string;
  /** ISO `updatedAt` of the target being edited. Sent back so a concurrent change answers 409. */
  expectedUpdatedAt?: string;
};

const EMPTY_TARGET_FORM: TargetFormState = {
  partner: "walmart",
  channel: "retail_syndication",
  transport: "https_push",
  endpointUrl: "",
  savedEndpointUrl: null,
  enabled: true,
  authHeaderName: "",
  partnerAccountId: "",
  credential: "",
};

/** The saved endpoint is shown redacted, so it is never part of the request. */
export function buildTargetInput(form: TargetFormState): AdminSyndicationTargetInput {
  const isSftp = form.transport === "sftp_direct";
  const endpointUrl = form.endpointUrl.trim();
  const port = (form.sftpPort ?? "").trim();
  const host = (form.sftpHost ?? "").trim();
  const username = (form.sftpUsername ?? "").trim();
  const remotePath = (form.sftpRemotePath ?? "").trim();
  const hostKeySha256 = (form.sftpHostKeySha256 ?? "").trim();
  const hostPublicKey = (form.sftpHostPublicKey ?? "").trim();
  return {
    partner: form.partner,
    channel: form.channel,
    transport: form.transport,
    // An SFTP target has no URL or header; the server builds its display URL.
    ...(!isSftp && endpointUrl ? { endpointUrl } : {}),
    enabled: form.enabled,
    ...(!isSftp && form.authHeaderName.trim()
      ? { authHeaderName: form.authHeaderName.trim() }
      : {}),
    ...(form.partnerAccountId.trim() ? { partnerAccountId: form.partnerAccountId.trim() } : {}),
    ...(form.credential ? { credential: form.credential } : {}),
    ...(isSftp
      ? {
          ...(host ? { sftpHost: host } : {}),
          ...(port ? { sftpPort: Number(port) } : {}),
          ...(username ? { sftpUsername: username } : {}),
          ...(remotePath ? { sftpRemotePath: remotePath } : {}),
          ...(hostKeySha256 ? { sftpHostKeySha256: hostKeySha256 } : {}),
          ...(hostPublicKey ? { sftpHostPublicKey: hostPublicKey } : {}),
        }
      : {}),
    // An edit is versioned. A new target must never overwrite a partner that already has one.
    ...(form.expectedUpdatedAt
      ? { expectedUpdatedAt: form.expectedUpdatedAt }
      : { createOnly: true }),
  };
}

const isBlank = (value: string | undefined) => !value || value.trim() === "";

/** The first thing missing from an SFTP form, or `null`. Everything but the port is required. */
export function validateSftpForm(form: TargetFormState, editing: boolean): string | null {
  if (form.transport !== "sftp_direct") return null;
  const missing = isBlank;
  if (missing(form.sftpHost)) return "Enter the SFTP host.";
  if (missing(form.sftpUsername)) return "Enter the SFTP username.";
  if (missing(form.sftpRemotePath)) return "Enter the remote folder, starting with /.";
  if (missing(form.sftpHostPublicKey)) return "Paste the host's public key line.";
  if (missing(form.sftpHostKeySha256)) return "Enter the host key fingerprint (SHA256:…).";
  const port = (form.sftpPort ?? "").trim();
  if (port && !/^\d{1,5}$/.test(port)) return "The port must be a number from 1 to 65535.";
  if (!editing && form.credential.trim() === "") return "Paste the private key.";
  return null;
}

/** The Add form offers only partners with no target yet; existing ones go through Edit. */
export function addablePartners(
  targets: readonly Pick<SyndicationTargetView, "partner">[],
): readonly { readonly value: RetailSyndicationPartner; readonly label: string }[] {
  const configured = new Set(targets.map((target) => target.partner));
  return PARTNER_OPTIONS.filter((option) => !configured.has(option.value));
}

export function targetFormFor(target: SyndicationTargetView): TargetFormState {
  return {
    partner: target.partner,
    channel: target.channel,
    transport: target.transport,
    endpointUrl: "",
    savedEndpointUrl: target.endpointUrl,
    hasCredential: target.hasCredential,
    enabled: target.enabled,
    authHeaderName: target.authHeaderName,
    partnerAccountId: target.partnerAccountId ?? "",
    credential: "",
    ...(target.sftp
      ? {
          sftpHost: target.sftp.host,
          sftpPort: String(target.sftp.port),
          sftpUsername: target.sftp.username,
          sftpRemotePath: target.sftp.remotePath,
          sftpHostKeySha256: target.sftp.hostKeySha256,
          sftpHostPublicKey: "",
        }
      : {}),
    expectedUpdatedAt: new Date(target.updatedAt).toISOString(),
  };
}

/** Disable is versioned too: a target changed since it was listed answers 409. */
export function expectedUpdatedAtFor(target: Pick<SyndicationTargetView, "updatedAt">): string {
  return new Date(target.updatedAt).toISOString();
}

/** Disabling a partner must not leave an open edit that could save it back on. */
export function editingAfterDisable<E extends { readonly initial: TargetFormState }>(
  editing: E | null,
  partner: RetailSyndicationPartner,
): E | null {
  return editing && editing.initial.partner === partner ? null : editing;
}

export interface TargetEditorState {
  /** Bumped on every open and close, so a late completion can tell whether its editor is still current. */
  readonly nonce: number;
  readonly editing: { readonly nonce: number; readonly initial: TargetFormState } | null;
  readonly saving: readonly RetailSyndicationPartner[];
  readonly disabling: RetailSyndicationPartner | null;
}

export type TargetEditorAction =
  | { readonly type: "edit"; readonly initial: TargetFormState }
  | { readonly type: "finish"; readonly nonce: number }
  | {
      readonly type: "saving";
      readonly partner: RetailSyndicationPartner;
      readonly active: boolean;
    }
  | { readonly type: "disableStart"; readonly partner: RetailSyndicationPartner }
  | { readonly type: "disableEnd" };

export const INITIAL_TARGET_EDITOR: TargetEditorState = {
  nonce: 0,
  editing: null,
  saving: [],
  disabling: null,
};

/** While a save or Disable is in flight no other change may start, and no editor may be swapped. */
export function targetEditorBusy(state: TargetEditorState): boolean {
  return state.saving.length > 0 || state.disabling !== null;
}

function closedEditor(state: TargetEditorState): TargetEditorState {
  return { ...state, nonce: state.nonce + 1, editing: null };
}

export function targetEditorReducer(
  state: TargetEditorState,
  action: TargetEditorAction,
): TargetEditorState {
  switch (action.type) {
    case "edit":
      return targetEditorBusy(state)
        ? state
        : {
            ...state,
            nonce: state.nonce + 1,
            editing: { nonce: state.nonce + 1, initial: action.initial },
          };
    case "finish":
      return action.nonce === state.nonce ? closedEditor(state) : state;
    case "saving": {
      const others = state.saving.filter((partner) => partner !== action.partner);
      return { ...state, saving: action.active ? [...others, action.partner] : others };
    }
    case "disableStart": {
      const next =
        editingAfterDisable(state.editing, action.partner) === null ? closedEditor(state) : state;
      return { ...next, disabling: action.partner };
    }
    case "disableEnd":
      return { ...state, disabling: null };
  }
}

export function TargetRow(props: {
  readonly target: SyndicationTargetView;
  readonly busy: boolean;
  readonly latest?: SyndicationDeliveryView | undefined;
  readonly onEdit: () => void;
}) {
  const { target } = props;
  const formatTime = useStoreTime();
  return (
    <tr data-target={target.partner} className="border-t border-ds-line">
      <td className="py-3">
        <span className="font-medium">{partnerLabel(target.partner)}</span>
        {target.enabled ? null : " · Disabled"}{" "}
        {!target.hasCredential ? <Badge tone="warn">No credential</Badge> : null}
        <span className="block text-[13px] leading-[18px] text-ds-muted">Published reviews</span>
      </td>
      <td>
        {target.transport === "sftp_direct"
          ? "Secure file transfer"
          : target.transport === "sftp_manifest"
            ? "File drop"
            : "Web address"}
      </td>
      <td>
        {props.latest ? (
          <>
            <Badge tone={syndicationStatusBadge(props.latest.status).tone}>
              {syndicationStatusBadge(props.latest.status).label}
            </Badge>{" "}
            {formatTime(props.latest.createdAt)}
          </>
        ) : (
          "—"
        )}
      </td>
      <td>
        <Button size="sm" variant="ghost" disabled={props.busy} onClick={props.onEdit}>
          Edit
        </Button>
      </td>
    </tr>
  );
}

export function TargetForm(props: {
  readonly onDisable?: (() => void) | undefined;
  readonly initial: TargetFormState;
  readonly editing: boolean;
  readonly onDone: () => void;
  /** A Disable for this partner is in flight, so saving would race it. */
  readonly blockedPartner?: RetailSyndicationPartner | null;
  /** Another save or Disable is in flight, so this form must not start a second change. */
  readonly locked?: boolean;
  readonly onSavingChange?: (partner: RetailSyndicationPartner, saving: boolean) => void;
  /** Partners the Add form may pick. Defaults to every partner. */
  readonly partnerOptions?: readonly {
    readonly value: RetailSyndicationPartner;
    readonly label: string;
  }[];
}) {
  const { client } = useStudio();
  const [form, setForm] = useState<TargetFormState>(props.initial);
  const [touched, setTouched] = useState(false);
  const save = useAction(
    async (input: AdminSyndicationTargetInput) => {
      props.onSavingChange?.(input.partner, true);
      try {
        return await client.upsertSyndicationTarget(input);
      } finally {
        props.onSavingChange?.(input.partner, false);
      }
    },
    {
      success: "Delivery target saved",
      onSuccess: () => {
        setForm((current) => ({ ...current, credential: "" }));
        props.onDone();
      },
    },
  );
  const set = <K extends keyof TargetFormState>(key: K, value: TargetFormState[K]) =>
    setForm((current) => ({ ...current, [key]: value }));
  const isSftp = form.transport === "sftp_direct";
  const keepsSavedEndpoint = props.editing && form.endpointUrl.trim() === "";
  const validateEndpoint = () =>
    isSftp
      ? validateSftpForm(form, props.editing)
      : keepsSavedEndpoint
        ? null
        : validateEndpointUrl(form.endpointUrl);
  const endpointError = touched ? validateEndpoint() : null;
  const sftpText = (
    key: "sftpHost" | "sftpPort" | "sftpUsername" | "sftpRemotePath" | "sftpHostKeySha256",
  ) => ({
    value: form[key] ?? "",
    onChange: (event: { currentTarget: { value: string } }) => set(key, event.currentTarget.value),
    disabled: pending,
    className: inputClass,
  });
  const blocked = props.blockedPartner === form.partner;
  const pending = save.pending || props.locked === true;
  return (
    <form
      className="flex min-h-full min-w-0 flex-col gap-3"
      onSubmit={(event) => {
        event.preventDefault();
        setTouched(true);
        if (pending || blocked || validateEndpoint()) return;
        void save.run(buildTargetInput(form));
      }}
    >
      {!props.onDisable ? (
        <label className="flex min-w-0 items-center gap-2 text-[13px] leading-[18px] text-ds-muted sm:col-span-2">
          <Checkbox
            checked={form.enabled}
            disabled={pending}
            onCheckedChange={(checked) => set("enabled", checked === true)}
          />
          <span>Send reviews to this partner (Enabled)</span>
        </label>
      ) : null}
      <Field label="Retail partner">
        {(id) => (
          <SelectField
            id={id}
            options={props.editing ? PARTNER_OPTIONS : (props.partnerOptions ?? PARTNER_OPTIONS)}
            value={form.partner}
            disabled={props.editing || pending}
            onValueChange={(value) => {
              if (!pending) set("partner", value as RetailSyndicationPartner);
            }}
          />
        )}
      </Field>
      <Field label="Feed to send">
        {(id) => (
          <SelectField
            id={id}
            options={CHANNEL_OPTIONS}
            disabled={pending}
            value={form.channel}
            onValueChange={(value) => set("channel", value as SyndicationChannel)}
          />
        )}
      </Field>
      <Field label="How to deliver">
        {(id) => (
          <SelectField
            id={id}
            options={TRANSPORT_OPTIONS}
            disabled={pending}
            value={form.transport}
            onValueChange={(value) => set("transport", value as SyndicationTransport)}
          />
        )}
      </Field>
      {isSftp ? (
        <>
          <Field label="Server address" hint="A public host name or address." error={endpointError}>
            {(id) => <input id={id} {...sftpText("sftpHost")} />}
          </Field>
          <div className="grid grid-cols-[6rem_1fr] gap-2">
            <Field label="Port" hint="Optional. Defaults to 22.">
              {(id) => <input id={id} inputMode="numeric" {...sftpText("sftpPort")} />}
            </Field>
            <Field label="Username">
              {(id) => <input id={id} autoComplete="off" {...sftpText("sftpUsername")} />}
            </Field>
          </div>
          <Field
            label="Remote folder"
            hint={
              props.editing && form.savedEndpointUrl
                ? `Saved: ${form.savedEndpointUrl}`
                : "The folder the file is written into, such as /inbound/reviews."
            }
          >
            {(id) => <input id={id} {...sftpText("sftpRemotePath")} />}
          </Field>
        </>
      ) : (
        <Field
          label="Delivery address"
          hint={
            props.editing
              ? `Leave blank to keep the saved endpoint${form.savedEndpointUrl ? ` (${form.savedEndpointUrl})` : ""}. Must start with https://.`
              : "Must start with https://."
          }
          error={endpointError}
        >
          {(id) => (
            <input
              id={id}
              type="url"
              inputMode="url"
              value={form.endpointUrl}
              onChange={(event) => set("endpointUrl", event.currentTarget.value)}
              disabled={pending}
              className={inputClass}
            />
          )}
        </Field>
      )}
      <SectionCard title="For developers">
        <div className="space-y-3">
          {isSftp ? (
            <>
              <Field
                label="Host key"
                hint={
                  props.editing
                    ? "Paste the host's key line again to save. Archway only trusts this key."
                    : "One line, such as ssh-ed25519 AAAA… Archway only trusts this key."
                }
              >
                {(id) => (
                  <textarea
                    id={id}
                    rows={2}
                    spellCheck={false}
                    value={form.sftpHostPublicKey ?? ""}
                    onChange={(event) => set("sftpHostPublicKey", event.currentTarget.value)}
                    disabled={pending}
                    className={inputClass}
                  />
                )}
              </Field>
              <Field
                label="Host key fingerprint"
                hint="SHA256:… from your partner. It must match the key."
              >
                {(id) => <input id={id} spellCheck={false} {...sftpText("sftpHostKeySha256")} />}
              </Field>
              <Field
                label="Private key"
                hint={
                  props.editing
                    ? "Leave blank to keep the saved key while the host, port, username and host key stay the same. It is never shown again."
                    : "Paste the OpenSSH or PEM private key. Stored encrypted. It is never shown again. Passwords are not supported."
                }
              >
                {(id) => (
                  <textarea
                    id={id}
                    rows={2}
                    autoComplete="off"
                    spellCheck={false}
                    placeholder={
                      form.hasCredential && form.transport === props.initial.transport
                        ? "Saved"
                        : undefined
                    }
                    value={form.credential}
                    onChange={(event) => set("credential", event.currentTarget.value)}
                    disabled={pending}
                    className={inputClass}
                  />
                )}
              </Field>
            </>
          ) : (
            <>
              <Field
                label="Credential header name"
                hint="Optional. Leave blank to use the standard Authorization header."
              >
                {(id) => (
                  <input
                    id={id}
                    value={form.authHeaderName}
                    onChange={(event) => set("authHeaderName", event.currentTarget.value)}
                    disabled={pending}
                    className={inputClass}
                  />
                )}
              </Field>
              <Field
                label="Credential"
                hint={
                  props.editing
                    ? "Leave blank to keep the saved credential. It is never shown again."
                    : "Stored encrypted. It is never shown again."
                }
              >
                {(id) => (
                  <input
                    id={id}
                    type="password"
                    autoComplete="off"
                    placeholder={
                      form.hasCredential && form.transport === props.initial.transport
                        ? "Saved"
                        : undefined
                    }
                    value={form.credential}
                    onChange={(event) => set("credential", event.currentTarget.value)}
                    disabled={pending}
                    className={inputClass}
                  />
                )}
              </Field>
            </>
          )}
        </div>
      </SectionCard>{" "}
      <Field label="Partner account (optional)" hint="Optional.">
        {(id) => (
          <input
            id={id}
            value={form.partnerAccountId}
            onChange={(event) => set("partnerAccountId", event.currentTarget.value)}
            disabled={pending}
            className={inputClass}
          />
        )}
      </Field>
      <div className="mt-auto border-t border-ds-line pt-4">
        <ButtonRow>
          <Button type="submit" variant="primary" disabled={save.disabled || blocked || pending}>
            {save.pending ? "Saving…" : "Save partner"}
          </Button>
          <Button type="button" variant="secondary" disabled={pending} onClick={props.onDone}>
            Cancel
          </Button>
          {props.onDisable ? (
            <ConfirmAction
              label="Disable"
              triggerVariant="ghost"
              confirmLabel="Disable partner"
              confirmVariant="primary"
              title={"Disable " + partnerLabel(form.partner) + "?"}
              description="Future deliveries to this partner stop. The delivery history stays."
              disabled={pending || blocked || save.disabled}
              onConfirm={props.onDisable}
            />
          ) : null}
        </ButtonRow>
        <InlineError error={save.error} />
      </div>
    </form>
  );
}

function AddOrEditTarget(props: {
  readonly onDisable: (target: SyndicationTargetView) => void;
  readonly list: readonly SyndicationTargetView[];
  readonly editing: { readonly nonce: number; readonly initial: TargetFormState } | null;
  readonly addNonce: number;
  readonly onDone: (nonce: number) => void;
  readonly locked: boolean;
  readonly blockedPartner: RetailSyndicationPartner | null;
  readonly onSavingChange: (partner: RetailSyndicationPartner, saving: boolean) => void;
}) {
  const formatTime = useStoreTime();
  const shared = {
    locked: props.locked,
    blockedPartner: props.blockedPartner,
    onSavingChange: props.onSavingChange,
  };
  if (props.editing) {
    const nonce = props.editing.nonce;
    const partner = props.editing.initial.partner;
    const target = props.list.find((t) => t.partner === partner && t.enabled);
    return (
      <>
        {" "}
        {target ? (
          <div className="text-xs text-ds-muted">
            {" "}
            <p className="break-all">
              {CHANNEL_LABELS[target.channel]} · {target.endpointUrl}
            </p>
            <p>
              {target.hasCredential ? "Credential saved · " : null}Last changed{" "}
              {formatTime(target.updatedAt)}
            </p>
            <Mono>{target.id}</Mono>
          </div>
        ) : null}
        <TargetForm
          key={nonce}
          initial={props.editing.initial}
          onDisable={target ? () => props.onDisable(target) : undefined}
          editing
          onDone={() => props.onDone(nonce)}
          {...shared}
        />
      </>
    );
  }
  const options = addablePartners(props.list);
  const first = options[0];
  if (!first)
    return (
      <p className="text-sm text-ds-muted">
        Every retail partner already has a target. Use Edit to change one.
      </p>
    );
  return (
    <TargetForm
      key={`new-${props.addNonce}-${first.value}`}
      initial={{ ...EMPTY_TARGET_FORM, partner: first.value }}
      editing={false}
      onDone={() => props.onDone(props.addNonce)}
      partnerOptions={options}
      {...shared}
    />
  );
}

export function DeliveriesTable(props: {
  readonly deliveries: readonly SyndicationDeliveryView[];
  readonly targets: readonly SyndicationTargetView[];
}) {
  const formatTime = useStoreTime();
  if (props.deliveries.length === 0)
    return (
      <Empty
        title="No deliveries yet."
        description="Queue a delivery to a partner to see it here."
      />
    );
  return (
    <div className="min-w-0">
      <table className="w-full text-left text-sm tabular-nums max-sm:block max-sm:[&_tbody]:block max-sm:[&_thead]:sr-only max-sm:[&_tbody_tr]:grid max-sm:[&_tbody_tr]:grid-cols-2 max-sm:[&_tbody_tr]:gap-2 max-sm:[&_tbody_tr]:py-3">
        <thead className="text-xs text-ds-muted">
          <tr>
            <th className="py-1 pr-3 font-medium">Queued</th>
            <th className="py-1 pr-3 font-medium">Partner</th>
            <th className="py-1 pr-3 font-medium">Reviews</th>
            <th className="py-1 pr-3 font-medium">Status</th>
            <th className="py-1 pr-3 font-medium">Tries</th>
          </tr>
        </thead>
        <tbody>
          {props.deliveries.map((delivery) => {
            const target = props.targets.find((candidate) => candidate.id === delivery.targetId);
            const badge = syndicationStatusBadge(delivery.status);
            return (
              <tr key={delivery.id} className="border-t border-ds-line align-top">
                <td className="py-2 pr-3">{formatTime(delivery.createdAt)}</td>
                <td className="py-2 pr-3">
                  {target ? partnerLabel(target.partner) : "Removed target"}
                </td>
                <td className="py-2 pr-3">
                  <span className="sm:hidden">Reviews · </span>
                  {delivery.reviewCount}
                </td>
                <td className="max-sm:col-span-2 sm:py-2 sm:pr-3">
                  <Badge className="whitespace-nowrap" tone={badge.tone}>
                    {badge.label}
                  </Badge>
                  {delivery.lastError ? (
                    <p className="mt-1 text-xs text-ds-muted [overflow-wrap:anywhere]">
                      {delivery.lastError.replaceAll("_", " ")}
                    </p>
                  ) : null}
                </td>
                <td className="max-sm:col-start-2 max-sm:row-start-2 py-2">
                  <span className="sm:hidden">Tries · </span>
                  {delivery.attempts}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      <TechnicalDetails label="For developers">
        {props.deliveries.map((delivery) => (
          <div className="py-2" key={delivery.id}>
            {formatTime(delivery.createdAt)}{" "}
            {delivery.lastError ? <p>{delivery.lastError}</p> : null}
            <p className="text-xs text-ds-muted">Delivery ID</p>
            <Mono>{delivery.id}</Mono>
            <p className="text-xs text-ds-muted">Batch key</p>
            <Mono>{delivery.batchKey}</Mono>
            <p className="text-xs text-ds-muted">Payload hash (SHA-256)</p>
            <Mono>{delivery.payloadSha256}</Mono>
            <p className="text-xs text-ds-muted">Attempts: {delivery.attempts}</p>
          </div>
        ))}
      </TechnicalDetails>
    </div>
  );
}

function RetailTargets({ rating }: { rating: ReactNode }) {
  const { client } = useStudio();
  const targets = useResource(CATALOG_RESOURCE_KEYS.syndicationTargets, () =>
    client.listSyndicationTargets(),
  );
  const deliveries = useResource(CATALOG_RESOURCE_KEYS.syndicationDeliveries, () =>
    client.listSyndicationDeliveries(),
  );
  const [editor, dispatchEditor] = useReducer(targetEditorReducer, INITIAL_TARGET_EDITOR);
  const [adding, setAdding] = useState(false);
  const [queueTarget, setQueueTarget] = useState("");
  const [batchKey, setBatchKey] = useState(() => `manual-${new Date().toISOString().slice(0, 10)}`);
  const [summary, setSummary] = useState<string | null>(null);
  const disable = useAction(client.disableSyndicationTarget.bind(client), {
    success: "Delivery target disabled",
  });
  const disableTarget = async (target: SyndicationTargetView) => {
    dispatchEditor({ type: "disableStart", partner: target.partner });
    try {
      await disable.run(target.id, expectedUpdatedAtFor(target));
    } finally {
      dispatchEditor({ type: "disableEnd" });
    }
  };
  const trackSaving = (partner: RetailSyndicationPartner, active: boolean) =>
    dispatchEditor({ type: "saving", partner, active });
  const busy = targetEditorBusy(editor);
  const enqueue = useAction(client.enqueueSyndicationDelivery.bind(client), {
    onSuccess: (result) =>
      setSummary(
        result.duplicate
          ? "That batch was already queued, so nothing new was added."
          : `Queued ${result.reviewCount} reviews for delivery.`,
      ),
  });
  const dispatch = useAction(client.dispatchSyndicationDeliveries.bind(client), {
    onSuccess: (report) =>
      setSummary(
        `Checked ${report.claimed} queued deliveries: ${report.delivered} delivered, ${report.retried} will retry, ${report.deadLettered} gave up.`,
      ),
  });

  return (
    <div className="grid min-w-0 gap-4 lg:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
      <div className="min-w-0">
        <SectionCard
          title="Retail partners"
          actions={
            targets.status === "ready" ? (
              <Button
                variant="secondary"
                disabled={busy || !addablePartners(targets.data).length}
                onClick={() => setAdding(true)}
              >
                Add partner
              </Button>
            ) : null
          }
        >
          <ResourceView resource={targets} label="delivery targets">
            {(list) => (
              <>
                {list.length === 0 ? (
                  <Empty
                    title="No retail partners connected."
                    description="Add one to start sending reviews."
                  />
                ) : (
                  <div className="overflow-x-auto">
                    <table className="w-full text-left text-sm">
                      <thead>
                        <tr>
                          <th>Partner</th>
                          <th>Sends by</th>
                          <th>Last delivery</th>
                          <th />
                        </tr>
                      </thead>
                      <tbody>
                        {list.map((target) => (
                          <TargetRow
                            key={target.id}
                            target={target}
                            busy={busy}
                            latest={
                              deliveries.status === "ready"
                                ? deliveries.data
                                    .filter((d) => d.targetId === target.id)
                                    .toSorted(
                                      (a, b) => b.createdAt.getTime() - a.createdAt.getTime(),
                                    )[0]
                                : undefined
                            }
                            onEdit={() =>
                              dispatchEditor({ type: "edit", initial: targetFormFor(target) })
                            }
                          />
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
                <InlineError error={disable.error} />
                {adding || editor.editing ? (
                  <SidePanel
                    title={
                      editor.editing
                        ? partnerLabel(editor.editing.initial.partner)
                        : "Add a retail partner"
                    }
                    onClose={() => {
                      if (!busy) {
                        setAdding(false);
                        dispatchEditor({ type: "finish", nonce: editor.nonce });
                      }
                    }}
                  >
                    <AddOrEditTarget
                      onDisable={(target) => void disableTarget(target)}
                      list={list}
                      editing={editor.editing}
                      addNonce={editor.nonce}
                      onDone={(nonce) => {
                        setAdding(false);
                        dispatchEditor({ type: "finish", nonce });
                      }}
                      locked={busy}
                      blockedPartner={editor.disabling}
                      onSavingChange={trackSaving}
                    />
                  </SidePanel>
                ) : null}
              </>
            )}
          </ResourceView>
        </SectionCard>
      </div>
      <div className="min-w-0">{rating}</div>
      <div className="min-w-0 lg:col-span-2">
        <SectionCard title="Send reviews now">
          {targets.status === "ready"
            ? ((list: readonly SyndicationTargetView[]) => (
                <>
                  <div className="grid min-w-0 gap-3 sm:grid-cols-[minmax(0,15rem)_minmax(0,15rem)_auto]">
                    <Field label="Partner">
                      {(id) => (
                        <SelectField
                          id={id}
                          placeholder="Choose a partner"
                          options={list
                            .filter((target) => target.enabled)
                            .map((target) => ({
                              value: target.id,
                              label: partnerLabel(target.partner),
                            }))}
                          value={queueTarget}
                          onValueChange={setQueueTarget}
                        />
                      )}
                    </Field>
                    <Field label="Name for this batch">
                      {(id) => (
                        <input
                          id={id}
                          value={batchKey}
                          onChange={(event) => setBatchKey(event.currentTarget.value)}
                          className={inputClass}
                        />
                      )}
                    </Field>
                    <div className="flex flex-col items-start gap-2 sm:pt-6">
                      <Button
                        variant="primary"
                        disabled={enqueue.disabled || !queueTarget || !batchKey.trim()}
                        onClick={() =>
                          void enqueue.run({ targetId: queueTarget, batchKey: batchKey.trim() })
                        }
                      >
                        Queue delivery
                      </Button>
                      <Button
                        variant="secondary"
                        disabled={dispatch.disabled}
                        onClick={() => void dispatch.run({})}
                      >
                        {dispatch.pending ? "Sending…" : "Send due deliveries"}
                      </Button>
                    </div>
                  </div>
                  {summary ? (
                    <p role="status" className="text-sm text-ds-foreground">
                      {summary}
                    </p>
                  ) : null}
                  <InlineError error={enqueue.error ?? dispatch.error} />
                </>
              ))(targets.data)
            : null}
          <p className="text-[13px] leading-[18px] text-ds-muted">
            <span className="text-ds-dim">The same name is never sent twice.</span> Deliveries are
            retried automatically.
          </p>
        </SectionCard>
        <div className="min-w-0 space-y-2 pt-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="font-medium">Recent deliveries</p>
            <Button
              size="sm"
              variant="secondary"
              disabled={deliveries.refreshing}
              onClick={deliveries.reload}
            >
              Check deliveries
            </Button>
          </div>
          <ResourceView resource={deliveries} label="deliveries">
            {(rows) => (
              <ResourceView resource={targets} label="delivery targets">
                {(list) => {
                  const retrying = rows.filter((row) => row.status === "failed").length;
                  return (
                    <>
                      {retrying > 0 && (
                        <Badge tone="warn">
                          {retrying === 1
                            ? "One delivery will try again"
                            : retrying + " deliveries will try again"}
                        </Badge>
                      )}
                      <DeliveriesTable deliveries={rows} targets={list} />
                    </>
                  );
                }}
              </ResourceView>
            )}
          </ResourceView>
        </div>
      </div>
    </div>
  );
}

/** "92%" for a rate, or a dash when nothing was attempted. */
export function formatSuccessRate(rate: number | null): string {
  return rate === null ? "-" : `${Math.round(rate * 100)}%`;
}

export function SyndicationAnalyticsTables(props: {
  readonly analytics: AdminSyndicationAnalytics;
}) {
  const formatTime = useStoreTime();
  const { partners, feeds } = props.analytics;
  return (
    <div className="grid min-w-0 gap-4">
      <div className="overflow-x-auto rounded-ds-md border border-ds-line [&_td]:p-3 [&_th]:p-3">
        <table className="w-full  text-left text-sm tabular-nums">
          <thead className="text-xs text-ds-muted">
            <tr>
              <th className="py-1 pr-3 font-medium">Channel</th>
              <th className="py-1 pr-3 font-medium">Pulls</th>

              <th className="py-1 pr-3 font-medium">Last pull</th>
            </tr>
          </thead>
          <tbody>
            {feeds.map((feed) => (
              <tr key={feed.channel} className="border-t border-ds-line align-top">
                <td className="py-2 pr-3">{CHANNEL_LABELS[feed.channel]}</td>
                <td className="py-2 pr-3">{feed.pullCount}</td>

                <td className="py-2 pr-3">
                  {feed.lastPulledAt ? formatTime(feed.lastPulledAt) : "Never"}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <dl className="space-y-2 px-3 text-sm">
        {partners.map((row) => {
          const { delivered, failed, deadLetter, pending } = row.deliveries;
          const failures = failed + deadLetter;
          return (
            <div key={row.targetId} className="flex justify-between gap-2">
              <dt className="text-ds-muted">
                {partnerLabel(row.partner)} delivery success{!row.enabled ? " (disabled)" : ""}
              </dt>
              <dd
                className="text-right tabular-nums"
                title={`Success rate ${formatSuccessRate(row.successRate)} · Reviews syndicated ${row.reviewsSyndicated ?? "Not known"} · Last successful sync ${row.lastSuccessfulSyncAt ? formatTime(row.lastSuccessfulSyncAt) : "Never"}`}
              >
                {delivered
                  ? delivered + " of " + (delivered + failures)
                  : "No successful deliveries"}
                {failed ? " · " + failed + " failed" : ""}
                {deadLetter ? " · " + deadLetter + " dead-lettered" : ""}
                {pending ? " · " + pending + " pending" : ""}
              </dd>
            </div>
          );
        })}
      </dl>
    </div>
  );
}

function SyndicationTab() {
  const { client, session } = useStudio();
  const feeds = useResource(CATALOG_RESOURCE_KEYS.feedStatus, () => client.listFeedStatus());
  const analytics = useResource(CATALOG_RESOURCE_KEYS.syndicationAnalytics, () =>
    client.getSyndicationAnalytics(),
  );
  const gsr = useResource(CATALOG_RESOURCE_KEYS.gsrEligibility, () => client.getGsrEligibility());
  const [reach, setReach] = useState(false);
  const [reveal, setReveal] = useState<{ channel: SyndicationChannel; url: string } | null>(null);
  const [rotatingChannel, setRotatingChannel] = useState<SyndicationChannel | null>(null);
  const rotate = useAction(client.rotateFeedToken.bind(client), {
    onSuccess: (rotation) =>
      setReveal({ channel: rotation.channel, url: feedPublicUrl(session.publicApiUrl, rotation) }),
  });
  const rotateChannel = async (channel: SyndicationChannel) => {
    setRotatingChannel(channel);
    await rotate.run(channel);
    setRotatingChannel(null);
  };
  return (
    <>
      {session.shopifyEmbedded ? <ShopAppCard /> : null}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="min-w-0 flex-1 text-[13px] leading-[18px] text-ds-muted">
          Feeds send published reviews. A new link replaces the old one. The previous link keeps
          working for 7 days while you update your channel, then expires automatically. Only store
          leads can create a new private link.
        </p>
        <Button variant="secondary" size="sm" onClick={() => setReach(true)}>
          Feed reach
        </Button>
      </div>
      <Card className="px-4">
        {analytics.status === "error" ? (
          <ResourceView resource={analytics} label="reach and health">
            {() => null}
          </ResourceView>
        ) : null}
        {analytics.status === "ready" && analytics.refreshError !== null ? (
          <div>
            <InlineError error={analytics.refreshError} />
            <Button size="sm" variant="secondary" onClick={analytics.reload}>
              Try again
            </Button>
          </div>
        ) : null}
        <Dialog open={reach} onOpenChange={setReach}>
          <DialogContent>
            <DialogHeader>
              <DialogTitle>Feed reach</DialogTitle>
              <DialogDescription>
                Partner deliveries and feed pulls over the last 30 days.
              </DialogDescription>
            </DialogHeader>
            <ResourceView resource={analytics} label="reach and health">
              {(data) => <SyndicationAnalyticsTables analytics={data} />}
            </ResourceView>
            <ResourceView resource={gsr} label="Google Seller Ratings">
              {(data) => (
                <p className="rounded-ds-md border border-ds-line bg-ds-subtle p-3 text-sm">
                  {!data.eligible ? (
                    <>
                      <TriangleAlert className="inline size-4" />{" "}
                      <strong>Google store rating eligibility unconfirmed.</strong> Google checks
                      the store before showing a rating.{" "}
                    </>
                  ) : (
                    "Google store rating · Eligible · "
                  )}
                  {data.reviewCount12m} reviews in the last 12 months
                </p>
              )}
            </ResourceView>
            <DialogFooter>
              <Button variant="primary" onClick={() => setReach(false)}>
                Done
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
        <ResourceView resource={feeds} label="feeds">
          {(status) => (
            <div role="table" aria-label="Channels">
              <div
                role="row"
                className="hidden min-h-9 grid-cols-[2fr_2fr_6rem] items-center gap-3 border-b border-ds-line text-xs text-ds-dim lg:grid"
              >
                <span className="grid grid-cols-[minmax(0,1fr)_7rem] gap-2">
                  <span>Channel</span>Status
                </span>
                <span className="grid grid-cols-2 gap-2">
                  <span className="pr-3 text-right">Reviews in last pull</span>Last pulled
                </span>
                <span className="sr-only">Action</span>
              </div>
              {SYNDICATION_CHANNELS.map((channel) => (
                <ChannelFeedCard
                  key={channel}
                  channel={channel}
                  status={status[channel]}
                  pull={
                    analytics.status === "ready"
                      ? analytics.data.feeds.find((f) => f.channel === channel)
                      : undefined
                  }
                  rotating={rotatingChannel === channel}
                  onRotate={() => void rotateChannel(channel)}
                />
              ))}
              {!session.shopifyEmbedded ? <ShopChannel /> : null}
            </div>
          )}
        </ResourceView>
        <InlineError error={rotate.error} />
      </Card>
      <FeedTokenRevealDialog reveal={reveal} onClose={() => setReveal(null)} />
      <RetailTargets
        rating={
          <ResourceView resource={gsr} label="Google Seller Ratings">
            {(eligibility) => <GsrEligibilityCard eligibility={eligibility} />}
          </ResourceView>
        }
      />
    </>
  );
}

export function CatalogView() {
  const { location } = useStudio();
  // Import is a form. The other tabs hold tables, so they use the full width.
  return (
    <Page wide={activeTab(location) !== "importers"}>
      <PageHeader title="Catalog and feeds" />
      <RouteTabs
        panels={{
          importers: <ImportersTab />,
          groups: <GroupsTab />,
          syndication: <SyndicationTab />,
          sampling: <SamplingTab />,
        }}
      />
    </Page>
  );
}
