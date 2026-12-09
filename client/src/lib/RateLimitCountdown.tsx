import { useEffect, useState } from "react";
import { safeError } from "./trpc";

const COOLDOWN_REASON_CODES = new Set([
  "EMAIL_CODE_RESEND_TOO_SOON",
  "EMAIL_CODE_SEND_LIMIT",
  "EMAIL_CODE_COOLDOWN",
  "EMAIL_CODE_DAILY_LIMIT",
]);

function boundedSeconds(raw: unknown): number | null {
  if (typeof raw === "number" && Number.isFinite(raw)) {
    const n = Math.ceil(raw);
    return n > 0 && n <= 604_800 ? n : null;
  }
  if (typeof raw === "string" && /^[0-9]{1,7}$/.test(raw)) {
    const n = Number(raw);
    return n > 0 && n <= 604_800 ? n : null;
  }
  return null;
}

export function retryDelaySeconds(error: unknown): number | null {
  const safe = safeError(error) as (ReturnType<typeof safeError> & { retryAfterSeconds?: unknown; details?: { retryAfterSeconds?: unknown } }) | undefined;
  const isRateOrCooldown = safe?.domainCode === "RATE_LIMITED" || (safe?.reasonCode !== undefined && COOLDOWN_REASON_CODES.has(safe.reasonCode));
  if (!isRateOrCooldown) return null;
  const fromPayload = boundedSeconds(safe?.retryAfterSeconds ?? safe?.details?.retryAfterSeconds);
  if (fromPayload !== null) return fromPayload;
  const { meta } = error as { meta?: { response?: Response } };
  return boundedSeconds(meta?.response?.headers.get("Retry-After"));
}

/** Reads the authoritative header. Announcements happen at start/end, not every tick. Never resubmits. */
export function RateLimitCountdown({ error }: { error: unknown }) {
  const delay = retryDelaySeconds(error);
  const [timer, setTimer] = useState<{ error: unknown; remaining: number }>();
  useEffect(() => {
    if (delay === null) return;
    const deadline = Date.now() + delay * 1000;
    const tick = () => {
      const remaining = Math.max(0, Math.ceil((deadline - Date.now()) / 1000));
      setTimer({ error, remaining });
      if (remaining === 0) window.clearInterval(interval);
    };
    const interval = window.setInterval(tick, 1000);
    tick();
    return () => window.clearInterval(interval);
  }, [delay, error]);
  if (delay === null) return null;
  const remaining = timer && timer.error === error ? timer.remaining : delay;
  return <p className="text-sm tabular-nums">
    <span className="sr-only" role="status">{remaining === 0 ? "You can try again now." : "Too many requests. Wait before trying again."}</span>
    <span aria-hidden="true">{remaining === 0 ? "You can try again now." :
      `Try again in ${Math.floor(remaining / 60) > 0 ? `${Math.floor(remaining / 60)} min ` : ""}${remaining % 60} sec.`}</span>
  </p>;
}
