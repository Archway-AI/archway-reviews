import { type KeyboardEvent, useState } from "react";
import { TechnicalDetails } from "../../ui.tsx";

export interface Column {
  /** On the axis, such as "Nov". */
  readonly tick: string;
  /** In the readout and the table, such as "November 2026". */
  readonly label: string;
  readonly count: number;
}

/** The smallest of 2, 4, 10, 20, 40, 100 … that holds the largest column, so half of it is whole. */
export function axisMax(largest: number): number {
  for (let scale = 1; ; scale *= 10) {
    for (const step of [2, 4, 10]) if (step * scale >= largest) return step * scale;
  }
}

const reviewCount = (count: number) =>
  `${count.toLocaleString("en-US")} ${count === 1 ? "review" : "reviews"}`;

export function ColumnChart(props: {
  readonly columns: readonly Column[];
  readonly label: string;
}) {
  const { columns } = props;
  const [active, setActive] = useState<number | null>(null);
  const max = axisMax(Math.max(...columns.map((column) => column.count), 0));
  const every = Math.ceil(columns.length / 6);
  const readout = active === null ? undefined : columns[active];
  const move = (event: KeyboardEvent) => {
    const step = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
    if (step === 0) return;
    event.preventDefault();
    setActive((at) => Math.max(0, Math.min(columns.length - 1, (at ?? -1) + step)));
  };
  return (
    <div className="min-w-0 space-y-3">
      <p aria-live="polite" className="min-h-5 text-sm text-ds-muted">
        {readout ? (
          <>
            <strong className="font-semibold text-ds-foreground">
              {reviewCount(readout.count)}
            </strong>{" "}
            {readout.label}
          </>
        ) : null}
      </p>
      <div className="grid min-w-0 grid-cols-[auto_minmax(0,1fr)] gap-x-2">
        <div
          aria-hidden="true"
          className="flex h-44 flex-col justify-between text-right text-xs leading-none text-ds-muted tabular-nums"
        >
          {[max, max / 2, 0].map((tick) => (
            <span key={tick} className="h-0 -translate-y-1.5">
              {tick.toLocaleString("en-US")}
            </span>
          ))}
        </div>
        <div
          role="group"
          tabIndex={0}
          aria-label={`${props.label}. Use the left and right arrow keys to read each column.`}
          data-column-chart=""
          className="relative flex h-44 min-w-0 focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-ds-accent"
          onKeyDown={move}
          onFocus={() => setActive((at) => at ?? columns.length - 1)}
          onBlur={() => setActive(null)}
          onPointerLeave={() => setActive(null)}
        >
          {[0, 50].map((top) => (
            <span
              key={top}
              aria-hidden="true"
              className="pointer-events-none absolute inset-x-0 border-t border-ds-line"
              style={{ top: `${top}%` }}
            />
          ))}
          <span
            aria-hidden="true"
            className="pointer-events-none absolute inset-x-0 bottom-0 border-t border-ds-line-strong"
          />
          {columns.map((column, index) => (
            <div
              key={column.label}
              data-column={column.count}
              className="relative flex min-w-0 flex-1 items-end justify-center px-px"
              onPointerEnter={() => setActive(index)}
            >
              <span
                className={`w-full max-w-6 rounded-t bg-(--ds-chart-teal) ${active === null || active === index ? "" : "opacity-50"}`}
                style={{
                  height: `${(column.count / max) * 100}%`,
                  minHeight: column.count > 0 ? 2 : 0,
                }}
              />
            </div>
          ))}
        </div>
        <div aria-hidden="true" className="col-start-2 mt-2 flex min-w-0 text-xs text-ds-dim">
          {columns.map((column, index) => (
            <span key={column.label} className="flex h-4 min-w-0 flex-1 justify-center">
              {index % every === 0 ? (
                <span className="whitespace-nowrap">{column.tick}</span>
              ) : null}
            </span>
          ))}
        </div>
      </div>
      <TechnicalDetails label="Show as a table">
        <table className="w-full max-w-sm text-sm">
          <tbody>
            {columns.map((column) => (
              <tr key={column.label} className="border-t border-ds-line first:border-t-0">
                <th scope="row" className="py-1 text-left font-normal text-ds-muted">
                  {column.label}
                </th>
                <td className="py-1 text-right tabular-nums">
                  {column.count.toLocaleString("en-US")}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </TechnicalDetails>
    </div>
  );
}

export function BarTable(props: {
  readonly compact?: boolean;
  readonly names: string;
  readonly countLabel?: string;
  readonly barLabel?: string;
  readonly values: string;
  readonly rows: readonly {
    readonly name: string;
    readonly count: number;
    readonly value: string;
  }[];
}) {
  const largest = Math.max(...props.rows.map((row) => row.count), 1);
  return (
    <table
      className={
        props.compact
          ? "w-full table-fixed text-[13px] leading-[18px]"
          : "w-full table-fixed text-sm"
      }
    >
      <thead className="text-xs text-ds-dim">
        <tr>
          <th scope="col" className="w-[38%] pb-2 text-left font-normal">
            {props.names}
          </th>
          <th scope="col" className="pb-2 text-left font-normal">
            {props.barLabel}
          </th>
          <th scope="col" className="w-16 pb-2 text-right font-normal">
            {props.countLabel ?? "Reviews"}
          </th>
          <th scope="col" className="w-16 pb-2 text-right font-normal">
            {props.values}
          </th>
        </tr>
      </thead>
      <tbody>
        {props.rows.map((row) => (
          <tr key={row.name}>
            <th scope="row" className="py-1.5 pr-3 text-left font-normal [overflow-wrap:anywhere]">
              {props.compact ? <span className="text-ds-muted">{row.name}</span> : row.name}
            </th>
            <td aria-hidden="true" className="py-1.5">
              <span
                className="block h-3 rounded-r bg-(--ds-chart-teal)"
                style={{ width: `${(row.count / largest) * 100}%` }}
              />
            </td>
            <td className="py-1.5 text-right tabular-nums">{row.count.toLocaleString("en-US")}</td>
            <td className="py-1.5 text-right tabular-nums">{row.value}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}
