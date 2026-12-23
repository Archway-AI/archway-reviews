import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@archwayai/ui/ui";
import type { AdminImportFormat } from "../../../client.ts";
import { IMPORT_FORMAT_OPTIONS } from "../../../index.tsx";

/** Drawn here, never loaded from the other app's site, so opening the page tells them nothing. */
const MARKS: Readonly<
  Record<AdminImportFormat, { readonly letters: string; readonly color?: string }>
> = {
  judgeme: { letters: "Jm", color: "bg-[#1e8888] text-white" },
  okendo: { letters: "Ok", color: "bg-[#01ebb6] text-black" },
  trustpilot: { letters: "Tp" },
  powerreviews_csv: { letters: "Pr" },
  powerreviews_xml: { letters: "Pr" },
  yotpo: { letters: "Yo", color: "bg-[#1b5bff] text-white" },
  loox: { letters: "Lx" },
  junip: { letters: "Ju", color: "bg-[#149644] text-white" },
  klaviyo: { letters: "Kl" },
  reviewsio: { letters: "Ri" },
};

export function SourceMark(props: { readonly format: AdminImportFormat }) {
  const { letters, color } = MARKS[props.format];
  return (
    <span
      aria-hidden="true"
      data-source-mark={props.format}
      className={`inline-flex size-5 shrink-0 items-center justify-center rounded-[5px] text-[0.625rem] leading-none font-semibold ${color ?? "border border-ds-line-strong bg-ds-subtle text-ds-foreground"}`}
    >
      {letters}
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
