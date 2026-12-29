import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@archwayai/ui";
import { useState } from "react";

export function ConfirmAction(props: {
  label: string;
  title: string;
  confirmLabel?: string;
  cancelLabel?: string;
  triggerVariant?: "secondary" | "ghost";
  confirmVariant?: "danger" | "primary";
  description: string;
  facts?: Readonly<Record<string, string | number>>;
  disabled: boolean;
  onConfirm: () => void;
  onOpenChange?: (open: boolean) => void;
}) {
  const [open, setOpen] = useState(false);
  function changeOpen(next: boolean) {
    setOpen(next);
    props.onOpenChange?.(next);
  }
  return (
    <Dialog open={open} onOpenChange={changeOpen}>
      <DialogTrigger asChild>
        <Button variant={props.triggerVariant ?? "secondary"} size="sm" disabled={props.disabled}>
          {props.label}
        </Button>
      </DialogTrigger>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{props.title}</DialogTitle>
          <DialogDescription>{props.description}</DialogDescription>
        </DialogHeader>
        {props.facts ? (
          <dl className="space-y-2 px-3 text-[13px] leading-[18px]">
            {Object.entries(props.facts).map(([label, value]) => (
              <div key={label} className="flex justify-between gap-3">
                <dt className="text-ds-muted">{label}</dt>
                <dd className="text-right [overflow-wrap:anywhere]">{value}</dd>
              </div>
            ))}
          </dl>
        ) : null}
        <DialogFooter>
          <Button onClick={() => changeOpen(false)}>{props.cancelLabel ?? "Cancel"}</Button>
          <Button
            variant={props.confirmVariant ?? "danger"}
            disabled={props.disabled}
            onClick={() => {
              changeOpen(false);
              props.onConfirm();
            }}
          >
            {props.confirmLabel ?? props.label}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
