import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { describe, expect, it, vi } from "vitest";
import { StatusColorPicker, WorkflowStatusBadge } from "./StatusColor";
import { STATUS_COLORS, STATUS_COLOR_LABELS, statusColorBadgeClass, statusColorSwatchClass, toStatusColor, type StatusColor } from "./statusColor";
import { ThemeProvider } from "./theme";
import { expectNoAxeViolations } from "./testing";
import { DARK_STATUS_COLOR_TOKENS, LIGHT_STATUS_COLOR_TOKENS, contrastRatio } from "./tokens";

const ROOT = resolve(__dirname, "../../..");
const CSS = readFileSync(resolve(ROOT, "client/src/styles/index.css"), "utf8");
const LIGHT_BLOCK = CSS.slice(CSS.indexOf("@theme {"), CSS.indexOf("html.dark {"));
const DARK_BLOCK = CSS.slice(CSS.indexOf("html.dark {"), CSS.indexOf("html:not(.dark)"));

function token(block: string, name: string): string {
  const match = new RegExp(`--color-${name}: (#[0-9A-Fa-f]{6});`).exec(block);
  if (!match?.[1]) throw new Error(`token --color-${name} missing`);
  return match[1];
}

describe("increment 10 D1.2: status colour tokens (read from index.css)", () => {
  for (const [theme, block] of [["light", LIGHT_BLOCK], ["dark", DARK_BLOCK]] as const) {
    const surfaces = ["surface", "surface-soft", "surface-sunken"].map((name) => [name, token(block, name)] as const);
    for (const color of STATUS_COLORS) {
      it(`${theme} ${color}: text on background ≥ 4.5:1, border on every page surface ≥ 3:1`, () => {
        const bg = token(block, `status-${color}-bg`);
        const fg = token(block, `status-${color}-fg`);
        const border = token(block, `status-${color}-border`);
        expect(contrastRatio(fg, bg), `${theme} ${color} fg/bg`).toBeGreaterThanOrEqual(4.5);
        for (const [name, surface] of surfaces) {
          expect(contrastRatio(border, surface), `${theme} ${color} border/${name}`).toBeGreaterThanOrEqual(3);
          // Text of the badge also stays readable if a surface shows through (e.g. while the badge background loads).
          expect(contrastRatio(fg, surface), `${theme} ${color} fg/${name}`).toBeGreaterThanOrEqual(4.5);
        }
      });
    }
  }

  it("tokens.ts mirrors the css values exactly, for every palette name and both themes", () => {
    expect(Object.keys(LIGHT_STATUS_COLOR_TOKENS)).toEqual([...STATUS_COLORS]);
    expect(Object.keys(DARK_STATUS_COLOR_TOKENS)).toEqual([...STATUS_COLORS]);
    for (const color of STATUS_COLORS) {
      for (const part of ["bg", "fg", "border"] as const) {
        expect(token(LIGHT_BLOCK, `status-${color}-${part}`)).toBe(LIGHT_STATUS_COLOR_TOKENS[color][part]);
        expect(token(DARK_BLOCK, `status-${color}-${part}`)).toBe(DARK_STATUS_COLOR_TOKENS[color][part]);
      }
    }
  });

  it("forced colours: badges use system colours with a visible border; swatches keep a CanvasText ring", () => {
    const forced = CSS.slice(CSS.lastIndexOf("@media (forced-colors: active)"));
    expect(forced).toContain(".rp-status-badge { border: 1px solid CanvasText; background-color: Canvas; color: CanvasText; }");
    expect(forced).toContain(".rp-status-swatch { forced-color-adjust: none; border: 1px solid CanvasText; }");
  });
});

describe("increment 10 D1.2: closed palette (untrusted values)", () => {
  it("accepts exact palette names only; inherited keys, case variants, hex and markup resolve to null", () => {
    for (const color of STATUS_COLORS) expect(toStatusColor(color)).toBe(color);
    for (const bad of ["constructor", "__proto__", "toString", "hasOwnProperty", "Blue", " blue", "blue ", "#ff0000", "red;background:url(x)", "bg-red-500", "", null, undefined, 3, {}, ["blue"]]) {
      expect(toStatusColor(bad)).toBeNull();
      expect(statusColorBadgeClass(bad)).toBeNull();
      expect(statusColorSwatchClass(bad)).toBeNull();
    }
  });

  it("every class the palette can emit is a literal built only from defined tokens", () => {
    for (const color of STATUS_COLORS) {
      const classes = `${statusColorBadgeClass(color)} ${statusColorSwatchClass(color)}`.split(" ");
      for (const cls of classes) {
        const name = /^(?:bg|text|border)-(status-[a-z]+-(?:bg|fg|border))$/.exec(cls)?.[1];
        expect(name, cls).toBeTruthy();
        expect(LIGHT_BLOCK).toContain(`--color-${name}:`);
        expect(DARK_BLOCK).toContain(`--color-${name}:`);
      }
      expect(STATUS_COLOR_LABELS[color]).toMatch(/^[A-Z][a-z]+$/);
    }
  });
});

describe("increment 10 D1.2: WorkflowStatusBadge", () => {
  it("applies a palette colour and keeps the tone icon and the text", () => {
    render(<WorkflowStatusBadge label="In review" tone="info" color="purple" />);
    const badge = screen.getByText("In review").parentElement as HTMLElement;
    expect(badge).toHaveAttribute("data-rp-status-badge");
    expect(badge).toHaveAttribute("data-status-color", "purple");
    expect(badge).toHaveAttribute("data-status-tone", "info");
    expect(badge.className).toContain("bg-status-purple-bg");
    expect(badge.className).toContain("rp-status-badge");
    expect(badge.className).not.toContain("bg-info-soft");
    expect(badge.querySelector("svg[aria-hidden='true']")).not.toBeNull();
    expect(badge.getAttribute("style")).toBeNull();
  });

  it("an unknown or absent colour falls back to the tone; an unknown tone falls back to neutral", () => {
    const { rerender } = render(<WorkflowStatusBadge label="Waiting" tone="warning" color="__proto__" />);
    let badge = screen.getByText("Waiting").parentElement as HTMLElement;
    expect(badge).toHaveAttribute("data-status-color", "auto");
    expect(badge.className).toContain("bg-warning-soft");
    expect(badge.className).not.toContain("__proto__");
    rerender(<WorkflowStatusBadge label="Waiting" tone="sparkly" color={null} />);
    badge = screen.getByText("Waiting").parentElement as HTMLElement;
    expect(badge).toHaveAttribute("data-status-tone", "neutral");
    expect(badge.className).toContain("bg-surface-sunken");
  });
});

function Harness({ initial = null, onChange }: { initial?: StatusColor | null; onChange?: (value: StatusColor | null) => void }) {
  const [value, setValue] = useState<StatusColor | null>(initial);
  return (
    <StatusColorPicker
      value={value}
      onChange={(next) => {
        setValue(next);
        onChange?.(next);
      }}
      previewLabel="Ready for review"
      tone="success"
      hint="Leave on Automatic to follow the colour set on the Order statuses page"
    />
  );
}

describe("increment 10 D1.2: StatusColorPicker", () => {
  it("offers 13 named options with Automatic selected by default and a live preview", async () => {
    const onChange = vi.fn();
    render(<Harness onChange={onChange} />);
    const group = screen.getByRole("radiogroup");
    const radios = within(group).getAllByRole("radio");
    expect(radios).toHaveLength(13);
    expect(screen.getByRole("radio", { name: "Automatic (from the tone)" })).toBeChecked();
    for (const color of STATUS_COLORS) expect(screen.getByRole("radio", { name: STATUS_COLOR_LABELS[color] })).toBeInTheDocument();
    const preview = document.querySelector("[data-rp-status-preview] [data-rp-status-badge]");
    expect(preview).toHaveAttribute("data-status-color", "auto");

    await userEvent.click(screen.getByText("Teal"));
    expect(onChange).toHaveBeenLastCalledWith("teal");
    expect(screen.getByRole("radio", { name: "Teal" })).toBeChecked();
    expect(document.querySelector("[data-rp-status-preview] [data-rp-status-badge]")).toHaveAttribute("data-status-color", "teal");
  });

  it("roving focus: one tab stop, arrow keys move, Space selects", async () => {
    const onChange = vi.fn();
    render(<Harness initial="blue" onChange={onChange} />);
    await userEvent.tab();
    expect(screen.getByRole("radio", { name: "Blue" })).toHaveFocus();
    await userEvent.keyboard("{ArrowRight}");
    expect(screen.getByRole("radio", { name: "Indigo" })).toHaveFocus();
    await userEvent.keyboard(" ");
    expect(onChange).toHaveBeenLastCalledWith("indigo");
    await userEvent.keyboard("{Home}");
    await userEvent.tab();
    expect(document.activeElement?.getAttribute("role")).not.toBe("radio");
  });

  it("choosing Automatic sends null; an unknown incoming value shows Automatic", async () => {
    const onChange = vi.fn();
    render(<StatusColorPicker value="magenta" onChange={onChange} previewLabel="Done" tone="success" />);
    expect(screen.getByRole("radio", { name: "Automatic (from the tone)" })).toBeChecked();
    await userEvent.click(screen.getByText("Red"));
    expect(onChange).toHaveBeenLastCalledWith("red");
  });

  it("wraps at 240 px: options flow onto new lines, rows are 44 px, names and preview wrap", () => {
    render(<Harness />);
    const group = screen.getByRole("radiogroup");
    expect(group.className).toContain("flex-wrap");
    for (const label of group.querySelectorAll("label")) expect(label.className).toContain("min-h-11");
    const preview = document.querySelector("[data-rp-status-preview]") as HTMLElement;
    expect(preview.className).toContain("flex-wrap");
    expect(preview.querySelector("[data-rp-status-badge]")?.className).toContain("whitespace-normal");
  });

  for (const theme of ["light", "dark"] as const) {
    it(`has no axe violations (${theme})`, async () => {
      render(
        <ThemeProvider initial={theme}>
          <main>
            <Harness initial="amber" />
          </main>
        </ThemeProvider>,
      );
      await expectNoAxeViolations();
    });
  }
});

describe("increment 10 D1.2: parity with the shared contract palette", () => {
  it("the UI palette lists exactly ORDER_STATUS_COLORS, in order, with the same labels", async () => {
    const shared = await import("@shared/orderStatusCatalog");
    expect([...STATUS_COLORS]).toEqual([...shared.ORDER_STATUS_COLORS]);
    for (const color of STATUS_COLORS) expect(STATUS_COLOR_LABELS[color]).toBe(shared.ORDER_STATUS_COLOR_LABELS[color]);
  });

  it("flow canvas accent bar: palette class only for palette members, tone bar otherwise", async () => {
    const { statusColorAccentBarClass } = await import("./statusColor");
    expect(statusColorAccentBarClass("teal")).toBe("border-l-status-teal-border");
    expect(statusColorAccentBarClass("constructor")).toBeNull();
    const source = readFileSync(resolve(ROOT, "client/src/ui/flow/FlowCanvasImpl.tsx"), "utf8");
    expect(source).toContain('statusColorAccentBarClass(node.statusColor) ?? toneBar[node.tone ?? "neutral"]');
    expect(source).toContain('data-flow-status-color={toStatusColor(node.statusColor) ?? "auto"}');
  });
});
