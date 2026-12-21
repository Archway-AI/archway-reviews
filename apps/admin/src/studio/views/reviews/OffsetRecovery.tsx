import { Button } from "@archwayai/ui";

/** A failed later page must never strand the merchant: always offer a way back. */
export function OffsetRecovery(props: {
  readonly offset: number;
  readonly onPrevious: () => void;
  readonly onFirstPage: () => void;
}) {
  if (props.offset <= 0) return null;
  return (
    <div className="flex flex-wrap gap-2" data-offset-recovery="">
      <Button size="sm" variant="secondary" onClick={props.onPrevious}>
        Previous
      </Button>
      <Button size="sm" variant="secondary" onClick={props.onFirstPage}>
        Back to page 1
      </Button>
    </div>
  );
}
