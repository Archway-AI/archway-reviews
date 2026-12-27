import { Button, Popover, PopoverContent, PopoverTrigger } from "@archwayai/ui";
import { ChevronDown, Search, X } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { type AdminProduct, ReviewsAdminApiError } from "../../../client.ts";
import { useResource, useStudio } from "../../runtime.tsx";
import { formatCount } from "../../shell-chrome.ts";
import { inputClass } from "../../ui.tsx";
import { plainProductId, productLabel } from "./product.ts";

interface ProductChoice {
  readonly id: string;
  readonly name: string | null;
}

interface ReviewedProduct {
  readonly productId: string | null;
  readonly productName?: string | null;
}

const SEARCH_DELAY_MS = 200;
/** The API's default page of products. */
const RESULT_LIMIT = 20;

export function ProductPicker(props: {
  readonly placeholder?: string;
  readonly id: string;
  readonly value: ProductChoice | null;
  /** Offered instead of a search when the API has none. */
  readonly pageReviews: readonly ReviewedProduct[];
  readonly onChange: (product: ProductChoice | null) => void;
}) {
  const [open, setOpen] = useState(false);
  const [searchMissing, setSearchMissing] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const label = props.value
    ? productLabel(props.value.id, props.value.name)
    : (props.placeholder ?? "All products");
  return (
    <div className="flex min-w-0 items-start gap-2">
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger
          ref={triggerRef}
          id={props.id}
          aria-label={`Product: ${label}`}
          title={props.value ? label : undefined}
          className={`${inputClass} min-h-9 cursor-pointer py-[0.4375rem] text-left leading-5`}
        >
          <span className="flex min-w-0 items-center justify-between gap-2">
            <span className="line-clamp-2 min-w-0 [overflow-wrap:anywhere]">{label}</span>
            <ChevronDown aria-hidden="true" className="size-4 shrink-0 text-ds-muted" />
          </span>
        </PopoverTrigger>
        <PopoverContent
          align="start"
          collisionPadding={16}
          aria-label="Choose a product"
          className="w-[min(26rem,calc(100vw-2rem))] p-0"
        >
          <ProductSearch
            chosenId={props.value?.id ?? null}
            pageReviews={props.pageReviews}
            searchMissing={searchMissing}
            onSearchMissing={() => setSearchMissing(true)}
            onPick={(product) => {
              setOpen(false);
              props.onChange(product);
            }}
          />
        </PopoverContent>
      </Popover>
      {props.value ? (
        <Button
          variant="secondary"
          aria-label="Clear product filter"
          title="Clear product filter"
          className="shrink-0"
          onClick={() => {
            triggerRef.current?.focus();
            props.onChange(null);
          }}
        >
          <X aria-hidden="true" className="size-4" />
        </Button>
      ) : null}
    </div>
  );
}

interface ProductOption extends ProductChoice {
  readonly label: string;
  readonly reviewCount: number | null;
}

function productsOnPage(reviews: readonly ReviewedProduct[], typed: string): ProductOption[] {
  const needle = typed.toLowerCase();
  const products = new Map<string, ProductOption>();
  for (const { productId: id, productName: name = null } of reviews) {
    if (id === null) continue;
    const matches = [name, id, plainProductId(id)].some((text) =>
      text?.toLowerCase().includes(plainProductId(needle)),
    );
    if (matches) products.set(id, { id, name, label: productLabel(id, name), reviewCount: null });
  }
  return [...products.values()];
}

const found = ({ productId: id, name, reviewCount }: AdminProduct): ProductOption => ({
  id,
  name,
  label: productLabel(id, name),
  reviewCount,
});

function useDelayed(value: string, delayMs: number): string {
  const [delayed, setDelayed] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setDelayed(value), delayMs);
    return () => clearTimeout(timer);
  }, [delayMs, value]);
  return delayed;
}

/** Mounted only while the picker is open, so every opening starts with an empty search. */
function ProductSearch(props: {
  readonly chosenId: string | null;
  readonly pageReviews: readonly ReviewedProduct[];
  readonly searchMissing: boolean;
  readonly onSearchMissing: () => void;
  readonly onPick: (product: ProductChoice) => void;
}) {
  const { client } = useStudio();
  const [query, setQuery] = useState("");
  const [cursor, setCursor] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const listId = useId();
  const typed = query.trim();
  const term = useDelayed(typed, SEARCH_DELAY_MS);
  const resource = useResource(
    props.searchMissing ? "listProducts" : `listProducts:${term}`,
    async () => {
      if (props.searchMissing) return null;
      try {
        return await client.listProducts({ search: term, limit: RESULT_LIMIT });
      } catch (error) {
        if (!(error instanceof ReviewsAdminApiError) || error.status !== 404) throw error;
        props.onSearchMissing();
        return null;
      }
    },
  );
  const onPageOnly = props.searchMissing || (resource.status === "ready" && resource.data === null);
  const waiting =
    !onPageOnly &&
    (typed !== term ||
      resource.status === "loading" ||
      (resource.status === "error" && resource.refreshing));
  const failed = !waiting && !onPageOnly && resource.status === "error";
  const matches = onPageOnly
    ? productsOnPage(props.pageReviews, typed)
    : !waiting && resource.status === "ready" && resource.data
      ? resource.data.map(found)
      : [];
  // A product with no published review is in no search result, so a typed ID still filters.
  const options: readonly ProductOption[] =
    !waiting && matches.length === 0 && /^\S*\d\S*$/.test(typed)
      ? [{ id: typed, name: null, label: `Use product ID ${typed}`, reviewCount: null }]
      : matches;
  // Products with the same name are told apart by the ID that the reviews store.
  const sharesLabel = (option: ProductOption) =>
    options.some((other) => other !== option && other.label === option.label);
  const active = Math.min(cursor, options.length - 1);
  const move = (next: number) => {
    const index = Math.max(0, Math.min(next, options.length - 1));
    setCursor(index);
    document.getElementById(`${listId}-${index}`)?.scrollIntoView({ block: "nearest" });
  };
  const nothing = !waiting && !failed && matches.length === 0;
  const where = onPageOnly ? " on this page" : "";
  return (
    <>
      <div className="flex items-center gap-2 border-b border-ds-line px-3 py-2.5">
        <Search aria-hidden="true" className="size-4 shrink-0 text-ds-muted" />
        <input
          ref={inputRef}
          role="combobox"
          aria-label="Search products"
          aria-expanded="true"
          aria-controls={listId}
          aria-autocomplete="list"
          aria-activedescendant={options[active] ? `${listId}-${active}` : undefined}
          autoComplete="off"
          maxLength={120}
          placeholder="Name or product ID"
          className="min-w-0 flex-1 bg-transparent text-sm text-ds-foreground outline-none"
          value={query}
          onChange={(event) => {
            setQuery(event.target.value);
            setCursor(0);
          }}
          onKeyDown={(event) => {
            if (event.key === "ArrowDown") {
              event.preventDefault();
              move(active + 1);
            } else if (event.key === "ArrowUp") {
              event.preventDefault();
              move(active - 1);
            } else if (event.key === "Enter") {
              event.preventDefault();
              const option = options[active];
              if (option) props.onPick(option);
            }
          }}
        />
      </div>
      {/* A fixed height keeps the search field still while results come and go. */}
      <div className="h-[min(14rem,40dvh)] overflow-y-auto">
        <p
          role="status"
          className={
            waiting || nothing
              ? "px-3 py-4 text-center text-sm text-ds-muted [overflow-wrap:anywhere]"
              : "sr-only"
          }
        >
          {waiting
            ? "Searching…"
            : failed
              ? ""
              : !nothing
                ? `${matches.length} ${matches.length === 1 ? "product" : "products"}`
                : typed
                  ? `No product${where} matches “${typed}”.`
                  : onPageOnly
                    ? "No products on this page."
                    : "No product has a published review yet."}
        </p>
        {failed ? (
          <div role="alert" className="space-y-2 px-3 py-4 text-center text-sm">
            <p className="text-ds-foreground">We couldn't load your products.</p>
            <Button
              size="sm"
              variant="secondary"
              onClick={() => {
                inputRef.current?.focus();
                resource.reload();
              }}
            >
              Try again
            </Button>
          </div>
        ) : null}
        <ul
          id={listId}
          role="listbox"
          aria-label="Products"
          className={options.length > 0 ? "p-1.5" : ""}
        >
          {options.map((option, index) => (
            <li
              key={option.id}
              id={`${listId}-${index}`}
              role="option"
              aria-selected={index === active}
              className={`flex cursor-pointer items-baseline justify-between gap-3 rounded-ds-sm px-3 py-2 text-sm ${index === active ? "bg-ds-hover" : ""}`}
              onMouseEnter={() => setCursor(index)}
              onClick={() => props.onPick(option)}
            >
              <span
                className={`min-w-0 text-ds-foreground [overflow-wrap:anywhere] ${option.id === props.chosenId ? "font-semibold" : ""}`}
              >
                {option.label}
                {sharesLabel(option) ? (
                  <span className="block text-xs font-normal text-ds-muted">{option.id}</span>
                ) : null}
              </span>
              {option.reviewCount === null ? null : (
                <span className="shrink-0 text-xs text-ds-muted tabular-nums">
                  {formatCount(option.reviewCount)}{" "}
                  {option.reviewCount === 1 ? "review" : "reviews"}
                </span>
              )}
            </li>
          ))}
        </ul>
      </div>
      {onPageOnly || matches.length === RESULT_LIMIT ? (
        <p className="border-t border-ds-line px-3 py-2 text-xs text-ds-muted">
          {onPageOnly
            ? "Only products of the reviews on this page are listed."
            : `The ${RESULT_LIMIT} with the most reviews. Type to find another.`}
        </p>
      ) : null}
    </>
  );
}
