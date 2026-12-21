/**
 * Increment 21: Searchable, keyboard-accessible "Business time zone" picker for platform.business_time_zone.
 */
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BUSINESS_TIME_ZONE_KEY, BusinessTimeZonePicker } from "./BusinessTimeZonePicker";
import { SettingEditDialog } from "./SettingDialogs";
import type { SettingView } from "./model";

afterEach(() => {
  cleanup();
});

describe("BusinessTimeZonePicker", () => {
  it("finds America/New_York when typing 'New York' or 'Eastern' and supports keyboard selection", () => {
    const onChange = vi.fn();
    render(<BusinessTimeZonePicker value="UTC" onChange={onChange} />);

    const combobox = screen.getByRole("combobox", { name: "Business time zone" });
    expect(screen.getByText(/Current local time in UTC:/i)).toBeTruthy();

    fireEvent.focus(combobox);
    fireEvent.change(combobox, { target: { value: "New York" } });
    const nyOption = screen.getByRole("option", { name: /America\/New_York/i });
    expect(nyOption).toBeTruthy();

    fireEvent.keyDown(combobox, { key: "Enter" });
    expect(onChange).toHaveBeenCalledWith("America/New_York");

    onChange.mockClear();
    fireEvent.focus(combobox);
    fireEvent.change(combobox, { target: { value: "Eastern" } });
    expect(screen.getByRole("option", { name: /America\/New_York/i })).toBeTruthy();
  });

  it("renders inside SettingEditDialog for platform.business_time_zone and saves the chosen IANA zone", async () => {
    const onSave = vi.fn().mockResolvedValue({ ok: true as const });
    const view: SettingView = {
      key: BUSINESS_TIME_ZONE_KEY,
      owner: "platform",
      group: "general",
      label: "Business time zone",
      description: "IANA time zone used when stamping accepted policy copies.",
      sensitivity: "internal",
      kind: "value",
      value: "UTC",
      defaultValue: "UTC",
      version: 1,
      updatedAt: null,
      invalidStored: false,
      exportable: true,
      configured: true,
      field: { type: "string", label: "Business time zone", required: true, nullable: false, minLength: 1, maxLength: 100 },
    };

    render(<SettingEditDialog view={view} onClose={vi.fn()} onSave={onSave} />);
    const combobox = screen.getByRole("combobox", { name: "Business time zone" });
    fireEvent.focus(combobox);
    fireEvent.change(combobox, { target: { value: "New York" } });
    fireEvent.mouseDown(screen.getByRole("option", { name: /America\/New_York/i }));

    expect(screen.getByText(/Current local time in America\/New_York:/i)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /Save/i }));
    await waitFor(() => {
      expect(onSave).toHaveBeenCalledWith("America/New_York");
    });
  });
});
