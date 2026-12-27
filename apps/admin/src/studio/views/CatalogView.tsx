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
import { FileText, Upload, X } from "lucide-react";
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
  type AdminSyndicationAnalytics,
  type AdminSyndicationTargetInput,
  type AdminProductGroupShare,
  type FeedTokenRotation,
  type UpsertProductGroupInput,
} from "../../client.ts";
import { IMPORT_FORMAT_OPTIONS } from "../../index.tsx";
import { activeTab } from "../routes.ts";
import { describeError, useAction, useResource, useStudio } from "../runtime.tsx";
import { syndicationStatusBadge } from "./syndication-status.ts";
import { SamplingTab } from "./catalog/SamplingTab.tsx";
import {
  CopyField,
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
import { importJobStore, useImportJob, type ImportOutcome } from "./importing/job.ts";
import { countCsvRows, importedBefore, importParts, splitCsv } from "./importing/parts.ts";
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

/** XML goes up in one piece, a CSV in parts. */
const maxImportMegabytes = (name: string): number => (/\.xml$/i.test(name) ? 5 : 20);
const GSR_MIN_REVIEWS = 100;

export const CHANNEL_LABELS: Readonly<Record<SyndicationChannel, string>> = {
  google_v2_4: "Google Product Reviews",
  meta_commerce: "Meta Commerce",
  tiktok_shop: "TikTok Shop",
  retail_syndication: "Retail syndication",
};

const CHANNEL_HELP: Readonly<Record<SyndicationChannel, string>> = {
  google_v2_4: "Sends your published reviews to Google Merchant Center.",
  meta_commerce: "Sends your published reviews to Facebook and Instagram shops.",
  tiktok_shop: "Sends your published reviews to TikTok Shop.",
  retail_syndication: "Sends your published reviews to retail partners you connect below.",
};

const PARTNER_OPTIONS = [
  { value: "walmart", label: "Walmart" },
  { value: "target", label: "Target" },
  { value: "bazaarvoice", label: "Bazaarvoice" },
  { value: "powerreviews", label: "PowerReviews" },
  { value: "google_seller_ratings", label: "Google Seller Ratings" },
  { value: "shop_app", label: "Shop app" },
] as const satisfies readonly { value: RetailSyndicationPartner; label: string }[];

const TRANSPORT_OPTIONS = [
  { value: "https_push", label: "Secure web push (HTTPS)" },
  { value: "signed_put", label: "Signed upload" },
  { value: "sftp_manifest", label: "File drop (SFTP manifest)" },
  { value: "sftp_direct", label: "SFTP direct (pinned host key)" },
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

function partnerLabel(partner: RetailSyndicationPartner): string {
  return PARTNER_OPTIONS.find((option) => option.value === partner)?.label ?? partner;
}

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
      <ImportRowsTable title="Rows that were left out" rows={report.unmapped} id="unmapped" />
      <ImportRowsTable title="Rows that conflicted" rows={report.conflicts} id="conflicts" />
      {report.rejectedMediaUrls.length > 0 ? (
        <details
          className="min-w-0 rounded-ds-md border border-ds-line bg-ds-card px-3 py-2 text-sm"
          data-import-table="rejected"
        >
          <summary className="cursor-pointer font-medium">
            Photo and video links we blocked ({report.rejectedMediaUrls.length})
          </summary>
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
        </details>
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
    <details
      className="min-w-0 rounded-ds-md border border-ds-line bg-ds-card px-3 py-2 text-sm"
      data-import-table={props.id}
    >
      <summary className="cursor-pointer font-medium">
        {props.title} ({props.rows.length})
      </summary>
      <div className="mt-2 overflow-x-auto">
        <table className="w-full text-left text-sm tabular-nums">
          <thead className="text-xs text-ds-muted">
            <tr>
              <th className="py-1 pr-3 font-medium">Row</th>
              <th className="py-1 pr-3 font-medium">Reason</th>
            </tr>
          </thead>
          <tbody>
            {props.rows.map((row) => (
              <tr key={`${row.rowIndex}-${row.reason}`} className="border-t border-ds-line">
                <td className="py-1 pr-3">{row.rowIndex + 1}</td>
                <td className="py-1 pr-3 [overflow-wrap:anywhere]">
                  {ROW_REASONS[row.reason] ?? row.reason}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </details>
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

/** The rest of a file goes up from this tab, so closing it would stop the import halfway. */
const askBeforeLeaving = (event: BeforeUnloadEvent) => event.preventDefault();

function ImportersTab() {
  const { client, navigate, notify } = useStudio();
  const store = importJobStore(client);
  const job = useImportJob(store);
  const forget = () => store.set({ status: "idle" });
  const [format, setFormat] = useState<AdminImportFormat | undefined>(undefined);
  const [formatSource, setFormatSource] = useState<"manual" | "detected" | null>(null);
  const [payload, setPayload] = useState("");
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
    async (source: AdminImportFormat, text: string) => {
      const isXml = source === "powerreviews_xml";
      const total = isXml ? 0 : countCsvRows(text);
      const file = { format: source, rowsInFile: isXml ? null : total };
      let rowsDone = 0;
      const before = store.get();
      const signal = store.begin();
      const mayLeave = () => window.removeEventListener("beforeunload", askBeforeLeaving);
      store.set({ status: "running", ...file, rowsDone });
      window.addEventListener("beforeunload", askBeforeLeaving);
      signal.addEventListener("abort", mayLeave);
      try {
        let imported: Omit<ImportOutcome, "pictures">;
        let ranBefore: unknown = null;
        try {
          imported = await importParts(
            isXml ? [{ payload: text, rows: 0 }] : splitCsv(text),
            ({ payload: rows, part }) =>
              client.runImport({ format: source, payload: rows, ...(part ? { part } : {}) }),
            (done) => {
              rowsDone = done;
              store.set({ status: "running", ...file, rowsDone });
            },
            signal,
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
        const pictures = mayHavePictures
          ? await copyPictures(
              text,
              ({ payload: rows }, from) =>
                client.copyImportPictures({ format: source, payload: rows, from }),
              (done, picturesAdded) =>
                store.set({ status: "running", ...file, rowsDone: done, picturesAdded }),
              signal,
            )
          : null;
        if (ranBefore !== null && (!pictures || (pictures.added === 0 && gotEverything(pictures))))
          throw ranBefore;
        const report = { ...imported, pictures };
        store.set({ status: "finished", ...file, report });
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

  const [reading, setReading] = useState(false);
  const [gate] = useState(createReadGate);

  const loadFile = async (file: File) => {
    const generation = gate.begin();
    forget();
    setKeptFormat(null);
    setPayload("");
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
      const text = await file.text();
      if (!gate.isCurrent(generation)) return;
      setFileInfo({ name: file.name, size: file.size });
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
  };

  const detected = useMemo(() => detectImportFormat(payload, fileInfo?.name), [payload, fileInfo]);
  const rowsInFile = useMemo(
    () => (payload === "" || detected === "powerreviews_xml" ? null : countCsvRows(payload)),
    [payload, detected],
  );
  const otherApp = format && detected && detected !== format && keptFormat !== format && detected;

  if (job.status === "running") return <ImportProgress {...job} />;
  if (
    job.status === "finished" &&
    (job.report.counts.total > 0 || (job.report.previouslyCompletedRows ?? 0) > 0)
  )
    return (
      <>
        <ImportResult
          {...job}
          onSeePublished={() => navigate("reviews", { tab: "published" })}
          onSeeQueue={() => navigate("reviews", { tab: "queue" })}
          onAgain={() => {
            backToForm.current = true;
            forget();
          }}
        />
        <ImportDetailTables report={job.report} />
        {job.report.batchId === null ? null : (
          <TechnicalDetails>
            <p className="text-xs text-ds-muted">Batch ID</p>
            <Mono>{job.report.batchId}</Mono>
          </TechnicalDetails>
        )}
      </>
    );

  const ready =
    canRunImport({ hasFormat: format !== undefined, payload, reading, fileError }) && !otherApp;
  const formatHint =
    format && formatSource === "detected"
      ? `Detected ${importFormatLabel(format)} from file header. Change if needed.`
      : "Pick the app your CSV or XML export came from.";

  return (
    <>
      <SectionCard
        title="Import reviews from another app"
        description="Bring reviews and their pictures over from the tool you used before. Importing the same file twice does not create duplicates."
      >
        <div ref={formRef} className="max-w-sm" data-import-format-select="">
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
                <div className="flex min-w-0 flex-wrap items-center justify-between gap-3">
                  <div className="flex min-w-0 items-center gap-3">
                    <FileText aria-hidden="true" className="size-4 shrink-0 text-ds-muted" />
                    <div className="min-w-0">
                      <p className="truncate text-sm font-medium text-ds-foreground">
                        {fileInfo.name}
                      </p>
                      <p className="text-xs text-ds-muted tabular-nums">
                        {formatFileSize(fileInfo.size)}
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
                    Up to 20 MB, or 5 MB for XML. Stays in your browser until you check against the
                    store or run the import.
                  </span>
                </label>
              )}
            </div>
          )}
        </Field>

        <div>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            aria-expanded={pasteOpen}
            onClick={() => setPasteOpen((open) => !open)}
          >
            {pasteOpen ? "Hide paste box" : "Paste CSV or XML instead"}
          </Button>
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
            className="min-w-0 space-y-2 rounded-ds-md border border-ds-warning bg-ds-warning-soft px-4 py-3 text-sm"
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

        {!otherApp && payload.trim() && canCheck(format) ? (
          <>
            <FileCheck source={format} text={payload} />
            {ready && <ServerPreview client={client} format={format} payload={payload} />}
          </>
        ) : (
          <p className="text-xs text-ds-muted">
            Check ratings, dates and publication status in the source file before importing.
          </p>
        )}

        <ButtonRow>
          <Button
            variant="primary"
            disabled={!ready || run.disabled}
            onClick={() => {
              if (format) void run.run(format, payload);
            }}
          >
            Run import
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
      {job.status === "finished" ? (
        <p role="alert" className="text-sm text-ds-danger">
          No reviews were found in the file. Check that the source app is right and that the first
          line still has the original column names. Then you can run the same file again.
        </p>
      ) : null}
    </>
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

export function GroupCard(props: {
  readonly group: ProductGroup;
  readonly shares: readonly AdminProductGroupShare[];
  readonly onShare: (share: AdminProductGroupShare) => void;
  readonly onRevoked: (shareId: string) => void;
}) {
  const { client, notify } = useStudio();
  const { group } = props;
  const [sku, setSku] = useState("");
  const [targetTenantId, setTargetTenantId] = useState("");
  const [targetProductId, setTargetProductId] = useState("");
  const add = useAction(client.addProductGroupMember.bind(client), {
    success: "Product added to the group",
    onSuccess: () => setSku(""),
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
  const formatTime = useStoreTime();

  return (
    <div
      className="min-w-0 space-y-3 rounded-ds-md border border-ds-line bg-ds-card p-4"
      data-group={group.groupKey}
    >
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <p className="font-medium">{group.title}</p>
          <p className="text-xs text-ds-muted">
            {scopeLabel(group.scope)} · {group.productIds.length} products · {props.shares.length}{" "}
            shared with other stores
          </p>
        </div>
        <Badge tone="neutral">{scopeLabel(group.scope)}</Badge>
      </div>
      <ul className="flex min-w-0 flex-wrap gap-2">
        {group.productIds.map((productId) => (
          <li
            key={productId}
            className="flex min-w-0 items-center gap-2 rounded-ds-sm border border-ds-line bg-ds-subtle px-2 py-1 text-xs"
          >
            <Mono>{productId}</Mono>
            <Button
              size="sm"
              variant="ghost"
              aria-label={`Remove ${productId} from ${group.title}`}
              disabled={remove.disabled}
              onClick={() => void remove.run(group.groupKey, productId)}
            >
              Remove
            </Button>
          </li>
        ))}
        {group.productIds.length === 0 ? (
          <li className="text-sm text-ds-muted">No products in this group yet.</li>
        ) : null}
      </ul>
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
          Add SKU
        </Button>
      </form>
      <InlineError error={add.error ?? remove.error} />
      <TechnicalDetails label="Share with another store">
        <p className="text-xs text-ds-muted">
          Sharing lets another store show this product's published reviews on one of its own
          products. You can revoke it at any time. The other store must accept before anything is
          shown.
        </p>
        <form
          className="grid min-w-0 gap-2 sm:grid-cols-2"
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
                className={`${inputClass} font-mono text-xs`}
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
          <div>
            <Button
              type="submit"
              size="sm"
              variant="secondary"
              disabled={grant.disabled || !targetTenantId.trim() || !targetProductId.trim()}
            >
              Grant sharing
            </Button>
          </div>
        </form>
        <InlineError error={grant.error} />
        {props.shares.length > 0 ? (
          <ul className="space-y-2">
            {props.shares.map((share) => (
              <li
                key={share.id}
                className="flex min-w-0 flex-wrap items-center justify-between gap-2 rounded-ds-sm border border-ds-line bg-ds-card p-2 text-sm"
              >
                <span className="min-w-0">
                  Shared with another store · <Mono>{share.targetProductId}</Mono> ·{" "}
                  {share.status === "accepted"
                    ? "Accepted"
                    : share.status === "revoked"
                      ? "Revoked"
                      : "Waiting for them"}{" "}
                  · {formatTime(share.createdAt)}
                </span>
                <Button
                  size="sm"
                  variant="danger"
                  disabled={revoke.disabled || share.status === "revoked"}
                  onClick={async () => {
                    const done = await revoke.run(group.groupKey, share.id);
                    if (done) props.onRevoked(share.id);
                  }}
                >
                  Revoke sharing
                </Button>
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-xs text-ds-muted">
            Sharing you grant here is listed above after you create it. Existing sharing from
            earlier sessions is not listed yet.
          </p>
        )}
        <InlineError error={revoke.error} />
      </TechnicalDetails>
    </div>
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

function CreateGroupForm() {
  const { client } = useStudio();
  const [groupKey, setGroupKey] = useState("");
  const [scope, setScope] = useState<ProductGroupScope>("sku_family");
  const [title, setTitle] = useState("");
  const [members, setMembers] = useState("");
  const [touched, setTouched] = useState(false);
  const create = useAction(client.upsertProductGroup.bind(client), {
    success: "Product group saved",
    onSuccess: () => {
      setGroupKey("");
      setTitle("");
      setMembers("");
      setTouched(false);
    },
  });
  const keyError = touched ? validateGroupKey(groupKey) : null;
  const titleError = touched && !title.trim() ? "Enter a name for this group." : null;
  return (
    <SectionCard
      title="Create a product group"
      description="Share reviews across variants or related products."
    >
      <form
        className="grid min-w-0 gap-3 sm:grid-cols-2"
        onSubmit={(event) => {
          event.preventDefault();
          setTouched(true);
          if (validateGroupKey(groupKey) || !title.trim()) return;
          void create.run(buildGroupInput({ groupKey, scope, title, members }));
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
        <Field
          label="Group key"
          hint="Letters, numbers and _ : . / - only, like season/winter. It cannot be changed later."
          error={keyError}
        >
          {(id) => (
            <input
              id={id}
              value={groupKey}
              onChange={(event) => setGroupKey(event.currentTarget.value)}
              className={`${inputClass} font-mono text-xs`}
            />
          )}
        </Field>
        <Field label="Type of group">
          {(id) => (
            <SelectField
              id={id}
              options={SCOPE_OPTIONS}
              value={scope}
              onValueChange={(value) => setScope(value as ProductGroupScope)}
            />
          )}
        </Field>
        <Field label="Starting products (SKUs)" hint="Optional. Separate with commas.">
          {(id) => (
            <input
              id={id}
              value={members}
              onChange={(event) => setMembers(event.currentTarget.value)}
              className={inputClass}
            />
          )}
        </Field>
        <div className="sm:col-span-2">
          <ButtonRow>
            <Button type="submit" variant="primary" disabled={create.disabled}>
              {create.pending ? "Saving…" : "Save group"}
            </Button>
          </ButtonRow>
          <InlineError error={create.error} />
        </div>
      </form>
    </SectionCard>
  );
}

function IncomingShares() {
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
      title="Incoming shares"
      description="Other stores can offer to share reviews on your products. Nothing appears until you accept."
    >
      <ResourceView resource={resource} label="shared reviews">
        {(shares) =>
          shares.length === 0 ? (
            <Empty
              title="No sharing offers."
              description="When another store offers to share reviews, it will appear here."
            />
          ) : (
            <ul className="space-y-2">
              {shares.map((share) => (
                <li
                  key={share.id}
                  className="min-w-0 space-y-2 rounded-ds-md border border-ds-line bg-ds-card p-3 text-sm"
                >
                  <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
                    <span className="min-w-0">
                      From another store, for your product <Mono>{share.targetProductId}</Mono> ·
                      offered {formatTime(share.createdAt)}
                    </span>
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
                  </div>
                  <ButtonRow>
                    {share.status === "pending" ? (
                      <Button
                        size="sm"
                        variant="primary"
                        disabled={accept.disabled}
                        onClick={() => void accept.run(share.id)}
                      >
                        Accept
                      </Button>
                    ) : null}
                    {share.status !== "revoked" ? (
                      <Button
                        size="sm"
                        variant="danger"
                        disabled={revoke.disabled}
                        onClick={() => void revoke.run(share.id)}
                      >
                        Revoke
                      </Button>
                    ) : null}
                  </ButtonRow>
                  <TechnicalDetails>
                    <p className="text-xs text-ds-muted">Source store ID</p>
                    <Mono>{share.ownerTenantId}</Mono>
                    <p className="text-xs text-ds-muted">Share ID</p>
                    <Mono>{share.id}</Mono>
                  </TechnicalDetails>
                </li>
              ))}
            </ul>
          )
        }
      </ResourceView>
      <InlineError error={accept.error ?? revoke.error} />
    </SectionCard>
  );
}

function GroupsTab() {
  const { client } = useStudio();
  const groups = useResource(CATALOG_RESOURCE_KEYS.productGroups, () => client.listProductGroups());
  const [shares, setShares] = useState<readonly AdminProductGroupShare[]>([]);
  return (
    <>
      <SectionCard
        title="Product groups"
        description="Reviews can be shared between products in the same group."
      >
        <ResourceView resource={groups} label="product groups">
          {(list) =>
            list.length === 0 ? (
              <Empty
                title="No product groups yet."
                description="Create one below to share reviews between related products."
              />
            ) : (
              <div className="space-y-3">
                {list.map((group) => (
                  <GroupCard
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
                ))}
              </div>
            )
          }
        </ResourceView>
      </SectionCard>
      <CreateGroupForm />
      <IncomingShares />
    </>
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
      <CopyField label={`${CHANNEL_LABELS[props.channel]} feed URL`} value={props.url} />
    </div>
  );
}

export function FeedTokenRevealDialog(props: {
  readonly reveal: { readonly channel: SyndicationChannel; readonly url: string } | null;
  readonly onClose: () => void;
}) {
  return (
    <Dialog
      open={props.reveal !== null}
      onOpenChange={(open) => (open ? undefined : props.onClose())}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Your new feed URL</DialogTitle>
          <DialogDescription>
            Paste it into the partner's dashboard to start the feed.
          </DialogDescription>
        </DialogHeader>
        {props.reveal ? (
          <FeedTokenRevealContent channel={props.reveal.channel} url={props.reveal.url} />
        ) : null}
        <div className="mt-4 flex justify-end">
          <Button variant="primary" onClick={props.onClose}>
            I've copied it
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

export function ChannelFeedCard(props: {
  readonly channel: SyndicationChannel;
  readonly status: SyndicationChannelStatus | undefined;
  readonly rotating: boolean;
  readonly onRotate: () => void;
}) {
  const formatTime = useStoreTime();
  const { status } = props;
  return (
    <div
      className="flex min-w-0 flex-col gap-3 rounded-ds-md border border-ds-line bg-ds-card p-4"
      data-feed-channel={props.channel}
    >
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
        <p className="font-medium">{CHANNEL_LABELS[props.channel]}</p>
        <Badge tone={status?.configured ? "ok" : "neutral"}>
          {status?.configured ? "Configured" : "Not set up"}
        </Badge>
      </div>
      <p className="text-sm text-ds-muted">{CHANNEL_HELP[props.channel]}</p>
      <dl className="grid grid-cols-2 gap-2 text-sm">
        <div className="min-w-0">
          <dt className="text-xs text-ds-muted">Reviews in feed</dt>
          <dd className="font-medium tabular-nums">
            {status ? status.publishedReviewCount.toLocaleString("en-US") : "-"}
          </dd>
        </div>
        <div className="min-w-0">
          <dt className="text-xs text-ds-muted">Link last changed</dt>
          <dd className="font-medium">
            {status?.lastRotatedAt ? formatTime(status.lastRotatedAt) : "Never"}
          </dd>
        </div>
      </dl>
      <div>
        <Button size="sm" variant="secondary" disabled={props.rotating} onClick={props.onRotate}>
          {props.rotating ? "Rotating…" : "Rotate feed token"}
        </Button>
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
      title="Google Seller Ratings"
      description="Google shows a store rating in search once you have enough recent reviews."
      badge={
        <Badge tone={eligibility.eligible ? "ok" : "warn"}>
          {eligibility.eligible ? "Eligible" : "Not yet eligible"}
        </Badge>
      }
    >
      <dl className="grid gap-3 sm:grid-cols-2">
        <div className="min-w-0">
          <dt className="text-xs text-ds-muted">Reviews in the last 12 months</dt>
          <dd className="font-medium tabular-nums">
            {eligibility.reviewCount12m.toLocaleString("en-US")} of {GSR_MIN_REVIEWS} needed
          </dd>
        </div>
        <div className="min-w-0">
          <dt className="text-xs text-ds-muted">Average score of published reviews</dt>
          <dd className="font-medium tabular-nums">
            {eligibility.averageRating === null ? "-" : eligibility.averageRating.toFixed(2)}
          </dd>
        </div>
      </dl>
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
  readonly disableDisabled: boolean;
  readonly onEdit: () => void;
  readonly onDisable: () => void;
}) {
  const { target } = props;
  const formatTime = useStoreTime();
  return (
    <li
      className="min-w-0 space-y-2 rounded-ds-md border border-ds-line bg-ds-card p-3 text-sm"
      data-target={target.partner}
    >
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <p className="font-medium">{partnerLabel(target.partner)}</p>
          <p className="text-xs text-ds-muted [overflow-wrap:anywhere]">
            {CHANNEL_LABELS[target.channel]} · {target.endpointUrl}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Badge tone={target.enabled ? "ok" : "neutral"}>
            {target.enabled ? "Active" : "Disabled"}
          </Badge>
          <Badge tone={target.hasCredential ? "ok" : "warn"}>
            {target.hasCredential ? "Credential saved" : "No credential"}
          </Badge>
        </div>
      </div>
      <ButtonRow>
        <Button size="sm" variant="secondary" disabled={props.busy} onClick={props.onEdit}>
          Edit
        </Button>
        {target.enabled ? (
          <Button
            size="sm"
            variant="danger"
            disabled={props.disableDisabled || props.busy}
            onClick={props.onDisable}
          >
            Disable
          </Button>
        ) : null}
      </ButtonRow>
      <p className="text-xs text-ds-muted">Last changed {formatTime(target.updatedAt)}</p>
      <TechnicalDetails>
        <p className="text-xs text-ds-muted">Target ID</p>
        <Mono>{target.id}</Mono>
      </TechnicalDetails>
    </li>
  );
}

export function TargetForm(props: {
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
      className="grid min-w-0 gap-3 sm:grid-cols-2"
      onSubmit={(event) => {
        event.preventDefault();
        setTouched(true);
        if (pending || blocked || validateEndpoint()) return;
        void save.run(buildTargetInput(form));
      }}
    >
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
          <Field label="SFTP host" hint="A public host name or address." error={endpointError}>
            {(id) => <input id={id} {...sftpText("sftpHost")} />}
          </Field>
          <Field label="SFTP port" hint="Optional. Defaults to 22.">
            {(id) => <input id={id} inputMode="numeric" {...sftpText("sftpPort")} />}
          </Field>
          <Field label="SFTP username">
            {(id) => <input id={id} autoComplete="off" {...sftpText("sftpUsername")} />}
          </Field>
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
          <Field
            label="Host public key"
            hint={
              props.editing
                ? "Paste the host's key line again to save. Archway only trusts this key."
                : "One line, such as ssh-ed25519 AAAA… Archway only trusts this key."
            }
          >
            {(id) => (
              <textarea
                id={id}
                rows={3}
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
        </>
      ) : (
        <Field
          label={props.editing ? "New endpoint URL" : "Endpoint URL"}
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
      <label className="flex min-w-0 items-center gap-2 text-sm sm:col-span-2">
        <input
          type="checkbox"
          checked={form.enabled}
          disabled={pending}
          onChange={(event) => set("enabled", event.currentTarget.checked)}
        />
        <span>Send reviews to this partner (Enabled)</span>
      </label>
      <Field label="Partner account ID" hint="Optional.">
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
      {isSftp ? (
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
              rows={5}
              autoComplete="off"
              spellCheck={false}
              value={form.credential}
              onChange={(event) => set("credential", event.currentTarget.value)}
              disabled={pending}
              className={inputClass}
            />
          )}
        </Field>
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
                value={form.credential}
                onChange={(event) => set("credential", event.currentTarget.value)}
                disabled={pending}
                className={inputClass}
              />
            )}
          </Field>
        </>
      )}
      <div className="sm:col-span-2">
        <ButtonRow>
          <Button type="submit" variant="primary" disabled={save.disabled || blocked || pending}>
            {save.pending ? "Saving…" : props.editing ? "Update target" : "Add target"}
          </Button>
          {props.editing ? (
            <Button variant="ghost" onClick={props.onDone}>
              Cancel
            </Button>
          ) : null}
        </ButtonRow>
        <InlineError error={save.error} />
      </div>
    </form>
  );
}

function AddOrEditTarget(props: {
  readonly list: readonly SyndicationTargetView[];
  readonly editing: { readonly nonce: number; readonly initial: TargetFormState } | null;
  readonly addNonce: number;
  readonly onDone: (nonce: number) => void;
  readonly locked: boolean;
  readonly blockedPartner: RetailSyndicationPartner | null;
  readonly onSavingChange: (partner: RetailSyndicationPartner, saving: boolean) => void;
}) {
  const shared = {
    locked: props.locked,
    blockedPartner: props.blockedPartner,
    onSavingChange: props.onSavingChange,
  };
  if (props.editing) {
    const nonce = props.editing.nonce;
    return (
      <TargetForm
        key={nonce}
        initial={props.editing.initial}
        editing
        onDone={() => props.onDone(nonce)}
        {...shared}
      />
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
    <div className="overflow-x-auto">
      <table className="w-full min-w-[32rem] text-left text-sm tabular-nums">
        <thead className="text-xs text-ds-muted">
          <tr>
            <th className="py-1 pr-3 font-medium">Queued</th>
            <th className="py-1 pr-3 font-medium">Partner</th>
            <th className="py-1 pr-3 font-medium">Reviews</th>
            <th className="py-1 pr-3 font-medium">Status</th>
            <th className="py-1 pr-3 font-medium">Details</th>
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
                <td className="py-2 pr-3">{delivery.reviewCount}</td>
                <td className="py-2 pr-3 whitespace-nowrap">
                  <Badge className="whitespace-nowrap" tone={badge.tone}>
                    {badge.label}
                  </Badge>
                  {delivery.lastError ? (
                    <p className="mt-1 text-xs text-ds-muted [overflow-wrap:anywhere]">
                      {delivery.lastError}
                    </p>
                  ) : null}
                </td>
                <td className="py-2 pr-3">
                  <TechnicalDetails>
                    <p className="text-xs text-ds-muted">Delivery ID</p>
                    <Mono>{delivery.id}</Mono>
                    <p className="text-xs text-ds-muted">Batch key</p>
                    <Mono>{delivery.batchKey}</Mono>
                    <p className="text-xs text-ds-muted">Payload hash (SHA-256)</p>
                    <Mono>{delivery.payloadSha256}</Mono>
                    <p className="text-xs text-ds-muted">Attempts: {delivery.attempts}</p>
                  </TechnicalDetails>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function RetailTargets() {
  const { client } = useStudio();
  const targets = useResource(CATALOG_RESOURCE_KEYS.syndicationTargets, () =>
    client.listSyndicationTargets(),
  );
  const deliveries = useResource(CATALOG_RESOURCE_KEYS.syndicationDeliveries, () =>
    client.listSyndicationDeliveries(),
  );
  const [editor, dispatchEditor] = useReducer(targetEditorReducer, INITIAL_TARGET_EDITOR);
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
    <SectionCard
      title="Retail partner delivery"
      description="Send your published reviews straight to a retail partner. Deliveries are retried automatically."
    >
      <ResourceView resource={targets} label="delivery targets">
        {(list) => (
          <>
            {list.length === 0 ? (
              <Empty
                title="No retail partners connected."
                description="Add one below to start sending reviews."
              />
            ) : (
              <ul className="space-y-2">
                {list.map((target) => (
                  <TargetRow
                    key={target.id}
                    target={target}
                    busy={busy}
                    disableDisabled={disable.disabled}
                    onEdit={() => dispatchEditor({ type: "edit", initial: targetFormFor(target) })}
                    onDisable={() => void disableTarget(target)}
                  />
                ))}
              </ul>
            )}
            <InlineError error={disable.error} />
            <div className="min-w-0 space-y-3 border-t border-ds-line pt-4">
              <p className="font-medium">
                {editor.editing ? "Update a partner" : "Add a retail partner"}
              </p>
              <AddOrEditTarget
                list={list}
                editing={editor.editing}
                addNonce={editor.nonce}
                onDone={(nonce) => dispatchEditor({ type: "finish", nonce })}
                locked={busy}
                blockedPartner={editor.disabling}
                onSavingChange={trackSaving}
              />
            </div>
            <div className="min-w-0 space-y-3 border-t border-ds-line pt-4">
              <p className="font-medium">Send reviews</p>
              <div className="grid min-w-0 gap-3 sm:grid-cols-2">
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
                <Field
                  label="Batch name"
                  hint="Using the same name twice never sends a batch twice."
                >
                  {(id) => (
                    <input
                      id={id}
                      value={batchKey}
                      onChange={(event) => setBatchKey(event.currentTarget.value)}
                      className={inputClass}
                    />
                  )}
                </Field>
              </div>
              <ButtonRow>
                <Button
                  variant="secondary"
                  disabled={enqueue.disabled || !queueTarget || !batchKey.trim()}
                  onClick={() =>
                    void enqueue.run({ targetId: queueTarget, batchKey: batchKey.trim() })
                  }
                >
                  Queue delivery
                </Button>
                <Button
                  variant="primary"
                  disabled={dispatch.disabled}
                  onClick={() => void dispatch.run({})}
                >
                  {dispatch.pending ? "Sending…" : "Send queued deliveries"}
                </Button>
              </ButtonRow>
              {summary ? (
                <p role="status" className="text-sm text-ds-foreground">
                  {summary}
                </p>
              ) : null}
              <InlineError error={enqueue.error ?? dispatch.error} />
            </div>
          </>
        )}
      </ResourceView>
      <div className="min-w-0 space-y-2 border-t border-ds-line pt-4">
        <p className="font-medium">Recent deliveries</p>
        <ResourceView resource={deliveries} label="deliveries">
          {(rows) => (
            <ResourceView resource={targets} label="delivery targets">
              {(list) => <DeliveriesTable deliveries={rows} targets={list} />}
            </ResourceView>
          )}
        </ResourceView>
      </div>
    </SectionCard>
  );
}

function ShopAppCard() {
  const { client } = useStudio();
  const groups = useResource(CATALOG_RESOURCE_KEYS.productGroups, () => client.listProductGroups());
  const [productId, setProductId] = useState("");
  const [summary, setSummary] = useState<string | null>(null);
  const sync = useAction(client.syncShopApp.bind(client), {
    onSuccess: (result) =>
      setSummary(
        result.skipped
          ? "Nothing was sent for that product."
          : `Sent ${result.reviewCount} reviews for that product to Shop.`,
      ),
  });
  const ingest = useAction(client.ingestShopApp.bind(client), {
    onSuccess: (result) =>
      setSummary(
        `Imported ${result.imported} reviews. Skipped ${result.skippedDuplicate} duplicates, ${result.skippedTombstoned} erased by their authors, and ${result.invalid} that were not valid.`,
      ),
  });
  const knownSkus =
    groups.status === "ready" ? [...new Set(groups.data.flatMap((group) => group.productIds))] : [];
  return (
    <SectionCard
      title="Shop app"
      description="Show your reviews in Shopify's Shop app, and bring Shop reviews back into your store."
    >
      <div className="grid min-w-0 gap-3 sm:grid-cols-2">
        <Field label="Product SKU">
          {(id) => (
            <>
              <input
                id={id}
                list={`${id}-skus`}
                value={productId}
                onChange={(event) => setProductId(event.currentTarget.value)}
                className={inputClass}
              />
              <datalist id={`${id}-skus`}>
                {knownSkus.map((sku) => (
                  <option key={sku} value={sku} />
                ))}
              </datalist>
            </>
          )}
        </Field>
      </div>
      <ButtonRow>
        <Button
          variant="secondary"
          disabled={sync.disabled || !productId.trim()}
          onClick={() => void sync.run({ productId: productId.trim() })}
        >
          Sync product to Shop
        </Button>
        <Button
          variant="secondary"
          disabled={ingest.disabled}
          onClick={() => void ingest.run({ reviews: [] })}
        >
          Ingest Shop reviews
        </Button>
      </ButtonRow>
      <p className="text-xs text-ds-muted">
        Shop reviews arrive from the Shop integration, which sends them to your store automatically.
        This button sends an empty batch, so it is a safe way to check the connection and changes
        nothing.
      </p>
      {summary ? (
        <p role="status" className="text-sm">
          {summary}
        </p>
      ) : null}
      <InlineError error={sync.error ?? ingest.error} />
    </SectionCard>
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
      {partners.length === 0 ? (
        <Empty
          title="No retail partners yet."
          description="Connect a partner below to see how its deliveries are doing."
        />
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full min-w-[36rem] text-left text-sm tabular-nums">
            <thead className="text-xs text-ds-muted">
              <tr>
                <th className="py-1 pr-3 font-medium">Partner</th>
                <th className="py-1 pr-3 font-medium">Delivered</th>
                <th className="py-1 pr-3 font-medium">Failed</th>
                <th className="py-1 pr-3 font-medium">Dead-lettered</th>
                <th className="py-1 pr-3 font-medium">Pending</th>
                <th className="py-1 pr-3 font-medium">Success rate</th>
                <th className="py-1 pr-3 font-medium">Reviews syndicated</th>
                <th className="py-1 pr-3 font-medium">Last successful sync</th>
              </tr>
            </thead>
            <tbody>
              {partners.map((row) => (
                <tr key={row.targetId} className="border-t border-ds-line align-top">
                  <td className="py-2 pr-3">
                    {partnerLabel(row.partner)}
                    {row.enabled ? null : (
                      <span className="text-xs text-ds-muted"> (disabled)</span>
                    )}
                  </td>
                  <td className="py-2 pr-3">{row.deliveries.delivered}</td>
                  <td className="py-2 pr-3">{row.deliveries.failed}</td>
                  <td className="py-2 pr-3">{row.deliveries.deadLetter}</td>
                  <td className="py-2 pr-3">{row.deliveries.pending}</td>
                  <td className="py-2 pr-3">{formatSuccessRate(row.successRate)}</td>
                  <td className="py-2 pr-3">{row.reviewsSyndicated ?? "-"}</td>
                  <td className="py-2 pr-3">
                    {row.lastSuccessfulSyncAt ? formatTime(row.lastSuccessfulSyncAt) : "Never"}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <div className="overflow-x-auto">
        <table className="w-full min-w-[24rem] text-left text-sm tabular-nums">
          <thead className="text-xs text-ds-muted">
            <tr>
              <th className="py-1 pr-3 font-medium">Feed</th>
              <th className="py-1 pr-3 font-medium">Pulls</th>
              <th className="py-1 pr-3 font-medium">Reviews in last pull</th>
              <th className="py-1 pr-3 font-medium">Last pulled</th>
            </tr>
          </thead>
          <tbody>
            {feeds.map((feed) => (
              <tr key={feed.channel} className="border-t border-ds-line align-top">
                <td className="py-2 pr-3">{CHANNEL_LABELS[feed.channel]}</td>
                <td className="py-2 pr-3">{feed.pullCount}</td>
                <td className="py-2 pr-3">{feed.reviewsLastPull ?? "-"}</td>
                <td className="py-2 pr-3">
                  {feed.lastPulledAt ? formatTime(feed.lastPulledAt) : "Never"}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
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
      <SectionCard
        title="Channel feeds"
        description="Each feed is a private link that Google, Meta or TikTok reads to pick up your published reviews."
      >
        <ResourceView resource={feeds} label="feeds">
          {(status) => (
            <div className="grid min-w-0 gap-3 sm:grid-cols-2">
              {SYNDICATION_CHANNELS.map((channel) => (
                <ChannelFeedCard
                  key={channel}
                  channel={channel}
                  status={status[channel]}
                  rotating={rotatingChannel === channel}
                  onRotate={() => void rotateChannel(channel)}
                />
              ))}
            </div>
          )}
        </ResourceView>
        <p className="text-xs text-ds-muted">
          Rotating makes a new private link. The previous link keeps working for 7 days while you
          update your channel, then expires automatically. Only store leads can do this.
        </p>
        <InlineError error={rotate.error} />
      </SectionCard>
      <FeedTokenRevealDialog reveal={reveal} onClose={() => setReveal(null)} />
      <RetailTargets />
      <SectionCard
        title="Reach & health"
        description="How each partner's deliveries and each feed's pulls went over the last 30 days."
      >
        <ResourceView resource={analytics} label="reach and health">
          {(data) => <SyndicationAnalyticsTables analytics={data} />}
        </ResourceView>
      </SectionCard>
      <ResourceView resource={gsr} label="Google Seller Ratings">
        {(eligibility) => <GsrEligibilityCard eligibility={eligibility} />}
      </ResourceView>
      <ShopAppCard />
    </>
  );
}

export function CatalogView() {
  const { location } = useStudio();
  // Import is a form. The other tabs hold tables, so they use the full width.
  return (
    <Page wide={activeTab(location) !== "importers"}>
      <PageHeader
        title="Catalog & feeds"
        description="Import reviews, group related products, and publish feeds to retail channels."
      />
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
