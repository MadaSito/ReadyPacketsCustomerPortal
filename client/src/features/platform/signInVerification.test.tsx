import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import axe from "axe-core";
import { describe, expect, it, vi } from "vitest";
import { managedPage } from "./model";
import { SignInVerificationView } from "./pages/SignInVerificationPage";

describe("SignInVerificationView", () => {
  it("shows the current default, enables save on change, explains the security trade-off, and passes axe", async () => {
    const onSave = vi.fn().mockResolvedValue(undefined);
    const { container } = render(
      <SignInVerificationView current="authenticator" pending={false} onSave={onSave} />,
    );

    const select = screen.getByLabelText("Default for new customers") as HTMLSelectElement;
    expect(select.value).toBe("authenticator");
    expect(screen.getByRole("button", { name: "Save default" })).toBeDisabled();
    expect(screen.getByText(/E-mail codes are weaker than an authenticator app/i)).toBeInTheDocument();
    expect(screen.getByText(/Administrators always use an authenticator app or passkey/i)).toBeInTheDocument();

    const { violations } = await axe.run(container, { rules: { "color-contrast": { enabled: false } } });
    expect(violations).toHaveLength(0);

    fireEvent.change(select, { target: { value: "both" } });
    const save = screen.getByRole("button", { name: "Save default" });
    expect(save).toBeEnabled();
    fireEvent.click(save);
    await waitFor(() => expect(onSave).toHaveBeenCalledWith("both"));
  });

  it("maps identity.mfa.* settings to the Sign-in verification page", () => {
    expect(managedPage({ key: "identity.mfa.default_method", managedBy: undefined })).toEqual({
      href: "/admin/settings/sign-in-verification",
      label: "Sign-in verification settings",
    });
  });
});
