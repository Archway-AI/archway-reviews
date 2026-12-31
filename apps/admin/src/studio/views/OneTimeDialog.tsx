import {
  Button,
  Dialog,
  DialogHeader,
  DialogTitle,
  DialogContent,
  DialogFooter,
  DialogDescription,
} from "@archwayai/ui";
import { useState, type ReactNode } from "react";

export function OneTimeDialog(props: {
  readonly value: string;
  readonly title: string;
  readonly copyLabel: string;
  readonly description: string;
  readonly children: ReactNode;
  readonly onDismiss: () => void;
}) {
  const [confirming, confirm] = useState(false);
  const [copied, setCopied] = useState(false);
  const [failed, setFailed] = useState(false);
  const close = () => (copied ? props.onDismiss() : confirm(!confirming));
  async function copy() {
    try {
      await navigator.clipboard.writeText(props.value);
      setCopied(true);
      setFailed(false);
    } catch {
      setFailed(true);
    }
  }
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      <DialogContent data-one-time-value="">
        <DialogHeader>
          <DialogTitle>{confirming ? "Close without copying?" : props.title}</DialogTitle>
          <DialogDescription>{props.description}</DialogDescription>
        </DialogHeader>
        {confirming ? (
          <DialogFooter>
            <Button autoFocus onClick={() => confirm(false)}>
              Keep open
            </Button>
            <Button variant="primary" onClick={props.onDismiss}>
              Close without copying
            </Button>
          </DialogFooter>
        ) : (
          <>
            {props.children}
            {failed ? <p role="alert">Copy failed. Select and copy the value manually.</p> : null}

            <DialogFooter>
              <Button onClick={close}>Done</Button>
              <Button variant="primary" onClick={() => void copy()}>
                {copied ? "Copied" : props.copyLabel}
              </Button>
            </DialogFooter>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}
