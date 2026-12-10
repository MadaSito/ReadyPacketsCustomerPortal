import { useRef, useState, type RefObject } from "react";
import { useMutation } from "@tanstack/react-query";
import { safeError, useTRPC } from "@/lib/trpc";
import { Callout, ConfirmDialog } from "@/ui";

export const EARLIER_SUBMISSION_HINT =
  "Files from an earlier submission can only be removed by our team.";
export const UNIFORM_NOT_FOUND_MESSAGE =
  "This file can no longer be removed. Refresh the page to see the current files.";
export const DEFAULT_REMOVAL_LIMIT_MESSAGE =
  "You have removed the maximum number of files on this order. Please contact us if you need to remove more.";
export const FILE_REMOVED_ANNOUNCEMENT = "File removed";

export interface RemovableFile {
  publicId: string;
  displayName: string;
  derivedFromPublicId?: string | null;
}

const KEY_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-";

export function createRemovalIdempotencyKey(): string {
  const length = 32;
  const bytes = new Uint8Array(length);
  if (typeof globalThis.crypto?.getRandomValues === "function") {
    globalThis.crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < length; i += 1) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  let out = "";
  for (let i = 0; i < length; i += 1) {
    out += KEY_ALPHABET[bytes[i]! % KEY_ALPHABET.length]!;
  }
  return out;
}

/** Converted audio lists show the derivative; customerRemove expects the original file id. */
export function removableFilePublicId(file: Pick<RemovableFile, "publicId" | "derivedFromPublicId">): string {
  return file.derivedFromPublicId ?? file.publicId;
}

export function customerRemoveErrorMessage(error: unknown): {
  message: string;
  shouldRefresh: boolean;
  retryable: boolean;
} {
  const safe = safeError(error);
  const code = safe?.reasonCode;
  if (!code) {
    return {
      message: "Could not reach the server. Try removing the file again.",
      shouldRefresh: false,
      retryable: true,
    };
  }
  switch (code) {
    case "FILE_NOT_FOUND":
      return { message: UNIFORM_NOT_FOUND_MESSAGE, shouldRefresh: true, retryable: false };
    case "FILE_EARLIER_SUBMISSION":
      return { message: EARLIER_SUBMISSION_HINT, shouldRefresh: true, retryable: false };
    case "CUSTOMER_REMOVAL_LIMIT":
      return {
        message: safe?.safeMessage ?? DEFAULT_REMOVAL_LIMIT_MESSAGE,
        shouldRefresh: false,
        retryable: false,
      };
    case "RATE_LIMITED":
      return {
        message: "Too many removal requests. Please wait a moment and try again.",
        shouldRefresh: false,
        retryable: false,
      };
    case "STAGE_NOT_OPEN":
    case "STAGE_LOCKED":
    case "STAGE_ACTION_OFF":
    case "ORDER_LOCKED":
    case "GRANT_READ_ONLY":
    case "FILE_NOT_REMOVABLE":
      return {
        message: UNIFORM_NOT_FOUND_MESSAGE,
        shouldRefresh: true,
        retryable: false,
      };
    default:
      return { message: UNIFORM_NOT_FOUND_MESSAGE, shouldRefresh: true, retryable: false };
  }
}

export function CustomerFileRemoveDialog({
  orderId,
  file,
  returnFocusRef,
  onClose,
  onRemoved,
  onError,
}: {
  orderId: string;
  file: RemovableFile | null;
  returnFocusRef?: RefObject<HTMLElement | null>;
  onClose: () => void;
  onRemoved: () => Promise<void> | void;
  onError: (message: string, shouldRefresh: boolean) => void;
}) {
  const trpc = useTRPC();
  const removeMutation = useMutation(trpc.files.customerRemove.mutationOptions());
  const [retryNotice, setRetryNotice] = useState<string | null>(null);
  const keyState = useRef<{ fileId: string; key: string } | null>(null);

  // Exact R7 wording; rendered strictly as React text (R29).
  const description = file
    ? `${file.displayName} will be removed from your order. You can upload a different file before you submit this phase. We may keep a copy for a limited time under our retention policy.`
    : undefined;

  return (
    <ConfirmDialog
      open={Boolean(file)}
      onOpenChange={(open) => {
        if (!open) {
          setRetryNotice(null);
          keyState.current = null;
          onClose();
        }
      }}
      title="Remove this file?"
      description={description}
      confirmLabel="Remove file"
      cancelLabel="Keep file"
      destructive
      returnFocusRef={returnFocusRef}
      onConfirm={async () => {
        if (!file) return;
        const targetId = removableFilePublicId(file);
        if (!keyState.current || keyState.current.fileId !== targetId) {
          keyState.current = { fileId: targetId, key: createRemovalIdempotencyKey() };
        }
        const idempotencyKey = keyState.current.key;
        setRetryNotice(null);
        try {
          await removeMutation.mutateAsync({
            orderPublicId: orderId,
            filePublicId: targetId,
            idempotencyKey,
          });
          keyState.current = null;
          await onRemoved();
        } catch (error) {
          const parsed = customerRemoveErrorMessage(error);
          if (parsed.retryable) {
            setRetryNotice(parsed.message);
            throw error;
          }
          keyState.current = null;
          onError(parsed.message, parsed.shouldRefresh);
        }
      }}
    >
      {retryNotice ? <Callout tone="warning" live="polite">{retryNotice}</Callout> : null}
    </ConfirmDialog>
  );
}
