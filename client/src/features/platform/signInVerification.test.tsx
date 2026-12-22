import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import axe from "axe-core";
import { describe, expect, it, vi } from "vitest";
import type { SignInVerificationSettings } from "@/lib/mfaMethod";
import { managedPage } from "./model";
import { SignInVerificationView } from "./pages/SignInVerificationPage";

const BASE_SETTINGS: SignInVerificationSettings = {
  method: "authenticator",
  defaultMethod: "authenticator",
  customerMethods: ["authenticator", "email"],
  customerSelfChange: false,
  notices: [],
  customersWaitingToChoose: 0,
};

describe("SignInVerificationView", () => {
  it("shows the current settings, locks authenticator app, renders server notices and waiting count, and passes axe", async () => {
    const onSave = vi.fn().mockResolvedValue(undefined);
    const { container } = render(
      <SignInVerificationView
        settings={{
          ...BASE_SETTINGS,
          defaultMethod: "choose",
          method: "authenticator",
          customersWaitingToChoose: 7,
          notices: [
            {
              code: "EMAIL_MAIL_NOT_READY",
              message: "Outgoing mail is not configured yet, so customers cannot pick e-mail codes until mail is ready.",
            },
          ],
        }}
        pending={false}
        onSave={onSave}
      />,
    );

    const select = screen.getByLabelText("Default for new customers") as HTMLSelectElement;
    expect(select.value).toBe("choose");
    expect(screen.getByRole("option", { name: "Let the customer choose at first sign-in" })).toBeInTheDocument();
    expect(screen.getByText(/Customers waiting to choose at first sign-in:/i)).toBeInTheDocument();
    expect(screen.getByText("7")).toBeInTheDocument();
    expect(screen.getByText(/Outgoing mail is not configured yet/i)).toBeInTheDocument();

    const authCheckbox = screen.getByRole("checkbox", { name: "Authenticator app (QR code)" });
    expect(authCheckbox).toBeChecked();
    expect(authCheckbox).toBeDisabled();

    const emailCheckbox = screen.getByRole("checkbox", { name: "E-mail code" });
    expect(emailCheckbox).toBeChecked();
    expect(emailCheckbox).toBeEnabled();

    const bothCheckbox = screen.getByRole("checkbox", { name: "Authenticator app or e-mail code" });
    expect(bothCheckbox).not.toBeChecked();

    const selfChangeSwitch = screen.getByRole("switch", { name: "Customers can change their own method" });
    expect(selfChangeSwitch).not.toBeChecked();

    expect(screen.getByRole("button", { name: "Save settings" })).toBeDisabled();
    expect(screen.getByText(/E-mail codes are weaker than an authenticator app/i)).toBeInTheDocument();
    expect(screen.getByText(/Administrators always use an authenticator app or passkey/i)).toBeInTheDocument();

    const { violations } = await axe.run(container, { rules: { "color-contrast": { enabled: false } } });
    expect(violations).toHaveLength(0);

    fireEvent.click(bothCheckbox);
    fireEvent.click(selfChangeSwitch);
    const save = screen.getByRole("button", { name: "Save settings" });
    expect(save).toBeEnabled();
    fireEvent.click(save);

    await waitFor(() =>
      expect(onSave).toHaveBeenCalledWith({
        method: "choose",
        customerMethods: ["authenticator", "email", "both"],
        customerSelfChange: true,
      }),
    );
  });

  it("maps identity.mfa.* settings to the Sign-in verification page", () => {
    expect(managedPage({ key: "identity.mfa.default_method", managedBy: undefined })).toEqual({
      href: "/admin/settings/sign-in-verification",
      label: "Sign-in verification settings",
    });
  });
});
