import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@archwayai/ui/ui";
import type { AdminImportFormat } from "../../../client.ts";
import { IMPORT_FORMAT_OPTIONS } from "../../../index.tsx";
import junip from "../../assets/source-apps/junip.svg";
import klaviyo from "../../assets/source-apps/klaviyo.png";
import loox from "../../assets/source-apps/loox.png";
import okendo from "../../assets/source-apps/okendo.png";
import reviewsio from "../../assets/source-apps/reviewsio.png";
import yotpo from "../../assets/source-apps/yotpo.png";

/** The app's own icon, or two letters where we have none. Kept here, so opening the page tells that company nothing. */
const MARKS: Readonly<
  Record<
    AdminImportFormat,
    { readonly icon: string } | { readonly letters: string; readonly color?: string }
  >
> = {
  judgeme: { letters: "Jm", color: "bg-[#1e8888] text-white" },
  okendo: { icon: okendo },
  trustpilot: { letters: "Tp" },
  powerreviews_csv: { letters: "Pr" },
  powerreviews_xml: { letters: "Pr" },
  yotpo: { icon: yotpo },
  loox: { icon: loox },
  junip: { icon: junip },
  klaviyo: { icon: klaviyo },
  reviewsio: { icon: reviewsio },
};

export function SourceMark(props: { readonly format: AdminImportFormat }) {
  const mark = MARKS[props.format];
  const shape = "inline-flex size-5 shrink-0 items-center justify-center rounded-[5px]";
  if ("icon" in mark) {
    return (
      <span
        aria-hidden="true"
        data-source-mark={props.format}
        className={`${shape} border border-ds-line bg-white`}
      >
        <img src={mark.icon} alt="" className="size-4 object-contain" />
      </span>
    );
  }
  return (
    <span
      aria-hidden="true"
      data-source-mark={props.format}
      className={`${shape} text-[0.625rem] leading-none font-semibold ${mark.color ?? "border border-ds-line-strong bg-ds-subtle text-ds-foreground"}`}
    >
      {mark.letters}
    </span>
  );
}

const optionOf = (format: AdminImportFormat | undefined) =>
  IMPORT_FORMAT_OPTIONS.find((option) => option.format === format);

export const sourceVendor = (format: AdminImportFormat): string =>
  optionOf(format)?.vendor ?? format;

export function SourceAppSelect(props: {
  readonly id: string;
  readonly value: AdminImportFormat | undefined;
  readonly onChange: (format: AdminImportFormat) => void;
}) {
  const chosen = optionOf(props.value);
  return (
    <Select
      value={props.value ?? ""}
      onValueChange={(value) => {
        const next = IMPORT_FORMAT_OPTIONS.find((option) => option.format === value);
        if (next) props.onChange(next.format);
      }}
    >
      <SelectTrigger
        id={props.id}
        className="w-full focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ds-foreground"
      >
        <SelectValue placeholder="Choose an app export">
          {chosen ? (
            <span className="flex min-w-0 items-center gap-2">
              <SourceMark format={chosen.format} />
              <span className="truncate">{chosen.label}</span>
            </span>
          ) : undefined}
        </SelectValue>
      </SelectTrigger>
      <SelectContent>
        {IMPORT_FORMAT_OPTIONS.map((option) => (
          <SelectItem key={option.format} value={option.format} textValue={option.label}>
            <span className="flex items-center gap-2">
              <SourceMark format={option.format} />
              {option.label}
            </span>
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}
