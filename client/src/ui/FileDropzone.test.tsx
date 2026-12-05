import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { FileDropzone } from "./FileDropzone";

const pick = (file: File) => fireEvent.change(document.querySelector('input[type="file"]')!, { target: { files: [file] } });
const pdf = () => new File(["x"], "Ice Queen invoice.pdf", { type: "application/pdf" });

describe("FileDropzone", () => {
  it("announces the selection by default", () => {
    const onFiles = vi.fn();
    render(<FileDropzone onFiles={onFiles} />);
    pick(pdf());
    expect(onFiles).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("status")).toHaveTextContent("1 file(s) selected.");
  });

  it("stays quiet on selection when announceSelection is false, but still reports size rejections", () => {
    const onFiles = vi.fn();
    render(<FileDropzone onFiles={onFiles} announceSelection={false} maxSize={10} />);
    pick(pdf());
    expect(onFiles).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("status")).toBeEmptyDOMElement();
    pick(new File(["x".repeat(50)], "Ice Queen large.pdf"));
    expect(screen.getByRole("status")).toHaveTextContent("1 file(s) exceed the 10 B limit and were not added.");
  });

  it("keeps focus on the button while busy and blocks picking and dropping", () => {
    const onFiles = vi.fn();
    const { rerender } = render(<FileDropzone onFiles={onFiles} />);
    const button = screen.getByRole("button", { name: "Choose files" });
    button.focus();
    rerender(<FileDropzone onFiles={onFiles} busy />);
    expect(button).toHaveFocus();
    expect(button).not.toBeDisabled();
    expect(button).toHaveAttribute("aria-disabled", "true");
    const input = document.querySelector<HTMLInputElement>('input[type="file"]')!;
    expect(input).toBeDisabled();
    const click = vi.spyOn(input, "click");
    fireEvent.click(button);
    expect(click).not.toHaveBeenCalled();
    fireEvent.drop(button.closest("div")!.parentElement!, { dataTransfer: { files: [pdf()] } });
    expect(onFiles).not.toHaveBeenCalled();
    rerender(<FileDropzone onFiles={onFiles} />);
    expect(button).not.toHaveAttribute("aria-disabled");
  });

  it("uses native disabled (not aria-disabled) when disabled", () => {
    render(<FileDropzone onFiles={vi.fn()} disabled busy />);
    const button = screen.getByRole("button", { name: "Choose files" });
    expect(button).toBeDisabled();
    expect(button).not.toHaveAttribute("aria-disabled");
  });
});
