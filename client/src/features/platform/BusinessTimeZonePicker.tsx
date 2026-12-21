/**
 * Increment 21 (LA3 / Business time zone): Searchable, keyboard-accessible IANA time zone picker
 * for `platform.business_time_zone` inside Admin Settings (/admin/settings -> General -> Business time zone).
 */
import { useEffect, useId, useMemo, useState, type KeyboardEvent } from "react";
import { Field, Input, cn } from "@/ui";

export const BUSINESS_TIME_ZONE_KEY = "platform.business_time_zone";

const FALLBACK_ZONES = [
  "UTC",
  "America/New_York",
  "America/Chicago",
  "America/Denver",
  "America/Phoenix",
  "America/Los_Angeles",
  "America/Anchorage",
  "Pacific/Honolulu",
  "America/Toronto",
  "America/Vancouver",
  "Europe/London",
  "Europe/Berlin",
  "Europe/Paris",
  "Asia/Tokyo",
  "Australia/Sydney",
] as const;

export interface TimeZoneOption {
  zone: string;
  longName: string;
  shortName: string;
  searchText: string;
}

function getAllIanaZones(): string[] {
  try {
    const intl = Intl as unknown as { supportedValuesOf?: (key: string) => string[] };
    const zones = intl.supportedValuesOf?.("timeZone");
    if (Array.isArray(zones) && zones.length > 0) {
      return zones.includes("UTC") ? zones : ["UTC", ...zones];
    }
  } catch {
    // Fall through to curated fallback list.
  }
  return [...FALLBACK_ZONES];
}

function buildTimeZoneOptions(referenceDate: Date): TimeZoneOption[] {
  const zones = getAllIanaZones();
  return zones.map((zone) => {
    let longName = zone;
    let shortName = "";
    try {
      const longParts = new Intl.DateTimeFormat("en-US", { timeZone: zone, timeZoneName: "long" }).formatToParts(referenceDate);
      longName = longParts.find((p) => p.type === "timeZoneName")?.value ?? zone;
      const shortParts = new Intl.DateTimeFormat("en-US", { timeZone: zone, timeZoneName: "short" }).formatToParts(referenceDate);
      shortName = shortParts.find((p) => p.type === "timeZoneName")?.value ?? "";
    } catch {
      // Keep zone name as fallback.
    }
    const normalizedZone = zone.replaceAll("/", " ").replaceAll("_", " ");
    const searchText = `${zone} ${normalizedZone} ${longName} ${shortName}`.toLowerCase();
    return { zone, longName, shortName, searchText };
  });
}

export function formatCurrentTimeInZone(zone: string, now: Date): string | null {
  try {
    return new Intl.DateTimeFormat("en-US", {
      timeZone: zone,
      weekday: "short",
      year: "numeric",
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
      timeZoneName: "short",
    }).format(now);
  } catch {
    return null;
  }
}

export function filterTimeZoneOptions(options: readonly TimeZoneOption[], query: string): TimeZoneOption[] {
  const trimmed = query.trim().toLowerCase();
  if (!trimmed) return [...options];
  const tokens = trimmed.split(/\s+/).filter(Boolean);
  return options.filter((opt) => tokens.every((tok) => opt.searchText.includes(tok)));
}

export interface BusinessTimeZonePickerProps {
  value: string;
  onChange: (zone: string) => void;
  error?: string;
}

export function BusinessTimeZonePicker({ value, onChange, error }: BusinessTimeZonePickerProps) {
  const listboxId = useId();
  const [now, setNow] = useState(() => new Date());
  const [searchQuery, setSearchQuery] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);

  const query = searchQuery ?? value;

  useEffect(() => {
    const timer = window.setInterval(() => setNow(new Date()), 30_000);
    return () => window.clearInterval(timer);
  }, []);

  const options = useMemo(() => buildTimeZoneOptions(new Date()), []);
  const filtered = useMemo(() => {
    // When the input matches the currently selected zone verbatim, show the full list on open so the user can browse.
    const effectiveQuery = query.trim() === value.trim() ? "" : query;
    return filterTimeZoneOptions(options, effectiveQuery).slice(0, 60);
  }, [options, query, value]);

  const clampedActive = filtered.length === 0 ? -1 : Math.min(activeIndex, filtered.length - 1);
  const currentLocalTime = formatCurrentTimeInZone(value, now);

  function selectZone(zone: string) {
    onChange(zone);
    setSearchQuery(null);
    setOpen(false);
  }

  function handleKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key === "ArrowDown") {
      event.preventDefault();
      if (!open) {
        setOpen(true);
        setActiveIndex(0);
      } else if (filtered.length > 0) {
        setActiveIndex((prev) => (prev + 1) % filtered.length);
      }
      return;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      if (!open) {
        setOpen(true);
        setActiveIndex(Math.max(0, filtered.length - 1));
      } else if (filtered.length > 0) {
        setActiveIndex((prev) => (prev - 1 + filtered.length) % filtered.length);
      }
      return;
    }
    if (event.key === "Home" && open && filtered.length > 0) {
      event.preventDefault();
      setActiveIndex(0);
      return;
    }
    if (event.key === "End" && open && filtered.length > 0) {
      event.preventDefault();
      setActiveIndex(filtered.length - 1);
      return;
    }
    if (event.key === "Escape" && open) {
      event.preventDefault();
      setOpen(false);
      setSearchQuery(null);
      return;
    }
    if (event.key === "Enter" && open && clampedActive >= 0 && filtered[clampedActive]) {
      event.preventDefault();
      selectZone(filtered[clampedActive].zone);
    }
  }

  const activeOptionId =
    open && clampedActive >= 0 && filtered[clampedActive]
      ? `${listboxId}-opt-${clampedActive}`
      : undefined;

  return (
    <div className="flex flex-col gap-3">
      <Field
        label="Business time zone"
        hint="Search by city, region, or zone name (for example, New York, Eastern, or UTC). Existing accepted copies keep the zone recorded when they were accepted."
        error={error}
      >
        <div className="relative">
          <Input
            role="combobox"
            aria-expanded={open}
            aria-controls={listboxId}
            aria-autocomplete="list"
            aria-activedescendant={activeOptionId}
            value={query}
            autoComplete="off"
            spellCheck={false}
            placeholder="Search time zones (e.g. New York, Eastern, UTC)"
            onFocus={() => {
              setOpen(true);
              setActiveIndex(0);
            }}
            onChange={(event) => {
              const next = event.currentTarget.value;
              setSearchQuery(next);
              setOpen(true);
              setActiveIndex(0);
              const exact = options.find((o) => o.zone.toLowerCase() === next.trim().toLowerCase());
              if (exact) onChange(exact.zone);
            }}
            onKeyDown={handleKeyDown}
          />
          {open ? (
            <ul
              id={listboxId}
              role="listbox"
              aria-label="Business time zone options"
              className="mt-1 max-h-60 overflow-y-auto rounded-[var(--radius-control)] border border-line bg-surface p-1 shadow-[var(--shadow-raised)]"
            >
              {filtered.length === 0 ? (
                <li className="px-3 py-2 text-sm text-muted">No matching IANA time zones.</li>
              ) : (
                filtered.map((opt, idx) => {
                  const selected = opt.zone === value;
                  const active = idx === clampedActive;
                  return (
                    <li
                      key={opt.zone}
                      id={`${listboxId}-opt-${idx}`}
                      role="option"
                      aria-selected={selected}
                      onMouseDown={(event) => {
                        event.preventDefault();
                        selectZone(opt.zone);
                      }}
                      onMouseEnter={() => setActiveIndex(idx)}
                      className={cn(
                        "flex cursor-pointer flex-col rounded-[var(--radius-control)] px-3 py-2 text-sm",
                        active ? "bg-surface-sunken text-ink" : "text-body",
                        selected && "font-semibold text-ink",
                      )}
                    >
                      <span className="font-mono text-xs text-ink">{opt.zone}</span>
                      <span className="text-xs text-muted">
                        {opt.longName}
                        {opt.shortName ? ` (${opt.shortName})` : ""}
                      </span>
                    </li>
                  );
                })
              )}
            </ul>
          ) : null}
        </div>
      </Field>

      <div
        role="status"
        aria-live="polite"
        className="rounded-[var(--radius-control)] border border-line bg-surface-muted px-3 py-2 text-sm text-body"
      >
        {currentLocalTime ? (
          <>
            <span className="font-medium text-ink">Current local time in {value}: </span>
            <span>{currentLocalTime}</span>
          </>
        ) : (
          <span className="text-danger">Select a valid IANA time zone from the list.</span>
        )}
      </div>
    </div>
  );
}
