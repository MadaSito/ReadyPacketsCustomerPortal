import { describe, expect, it } from "vitest";
import { TRANSITION_STEPS } from "@shared/domain";
import { toSessionView } from "@/lib/session";
import type { MeResult } from "@/lib/authApi";
import { decideRoute, safeNextPath, stepPath, stepPathsFor, type SessionView } from "./guard";

const anon: SessionView = { status: "anonymous" };
const full = (role: "customer" | "staff" | "admin"): SessionView => ({ status: "full", role });

describe("route guard", () => {
  it("loading never renders protected content", () => {
    for (const access of ["public", "transition", "customer", "staff", "admin"] as const) expect(decideRoute(access, "/x", { status: "loading" }).kind).toBe("loading");
  });
  it("anonymous: public renders, everything else goes to sign-in with a safe next", () => {
    expect(decideRoute("public", "/sign-in", anon)).toEqual({ kind: "render" });
    expect(decideRoute("customer", "/orders/01H", anon)).toEqual({ kind: "redirect", to: "/sign-in?next=%2Forders%2F01H" });
    expect(decideRoute("customer", "/", anon)).toEqual({ kind: "redirect", to: "/sign-in" });
    expect(decideRoute("admin", "/admin/audit", anon)).toEqual({ kind: "redirect", to: "/sign-in?next=%2Fadmin%2Faudit" });
    expect(decideRoute("transition", "/mfa", anon)).toEqual({ kind: "redirect", to: "/sign-in" });
  });
  it("remediation: always the nextStep screen, never data, no loops", () => {
    for (const step of TRANSITION_STEPS) {
      const s: SessionView = { status: "remediation", role: "customer", nextStep: step };
      const target = stepPath(step);
      expect(decideRoute("transition", target, s)).toEqual({ kind: "render" });
      for (const [access, path] of [["customer", "/orders"], ["staff", "/admin"], ["admin", "/admin/siem"], ["public", "/sign-in"], ["transition", "/change-password-other"]] as const) {
        const d = decideRoute(access, path, s);
        expect(d).toEqual({ kind: "redirect", to: target });
        // following the redirect renders (no loop)
        expect(decideRoute("transition", (d as { to: string }).to, s)).toEqual({ kind: "render" });
      }
    }
    const staffRem: SessionView = { status: "remediation", role: "admin", nextStep: "mfa_challenge" };
    expect(decideRoute("admin", "/admin", staffRem)).toEqual({ kind: "redirect", to: "/mfa" });
  });
  it("wrong transition screen redirects to the correct one", () => {
    const s: SessionView = { status: "remediation", role: "customer", nextStep: "enroll_mfa" };
    expect(decideRoute("transition", "/mfa", s)).toEqual({ kind: "redirect", to: "/mfa/enrol" });
    const ack: SessionView = { status: "remediation", role: "customer", nextStep: "acknowledge_recovery_codes" };
    expect(decideRoute("transition", "/mfa/enrol", ack)).toEqual({ kind: "render" });
  });
  it("increment 12: /welcome is canonical for complete_onboarding and hosts the pre-MFA steps only when welcomeHostsMfa", () => {
    expect(stepPath("complete_onboarding")).toBe("/welcome");
    const onboarding: SessionView = { status: "remediation", role: "customer", nextStep: "complete_onboarding" };
    expect(decideRoute("transition", "/welcome", onboarding)).toEqual({ kind: "render" });
    expect(decideRoute("customer", "/orders", onboarding)).toEqual({ kind: "redirect", to: "/welcome" });
    expect(decideRoute("transition", "/mfa/enrol", onboarding)).toEqual({ kind: "redirect", to: "/welcome" });
    expect(decideRoute("public", "/sign-in", onboarding)).toEqual({ kind: "redirect", to: "/welcome" });
    for (const step of ["enroll_mfa", "acknowledge_recovery_codes"] as const) {
      const hosted: SessionView = { status: "remediation", role: "customer", nextStep: step, welcomeHostsMfa: true };
      expect(stepPath(step, true)).toBe("/welcome");
      expect(decideRoute("customer", "/orders", hosted)).toEqual({ kind: "redirect", to: "/welcome" });
      expect(decideRoute("public", "/sign-in", hosted)).toEqual({ kind: "redirect", to: "/welcome" });
      expect(decideRoute("transition", "/welcome", hosted)).toEqual({ kind: "render" });
      expect(decideRoute("transition", "/mfa/enrol", hosted)).toEqual({ kind: "render" }); // standalone fallback stays reachable
      const plain: SessionView = { status: "remediation", role: "customer", nextStep: step };
      expect(decideRoute("transition", "/welcome", plain)).toEqual({ kind: "redirect", to: stepPath(step) });
    }
    // Never hosts other steps, even with the flag.
    for (const step of ["verify_email", "mfa_challenge", "change_password", "accept_policy"] as const) {
      expect(stepPathsFor(step, true)).not.toContain("/welcome");
      expect(decideRoute("transition", "/welcome", { status: "remediation", role: "customer", nextStep: step, welcomeHostsMfa: true })).toEqual({ kind: "redirect", to: stepPath(step) });
    }
    expect(safeNextPath("/welcome")).toBeNull();
  });
  it("increment 12: toSessionView passes welcomeHostsMfa for customers only", () => {
    const me = (role: "customer" | "staff", welcomeHostsMfa: boolean): MeResult => ({
      user: { publicId: "u1", role, name: "Zeus Greene", email: "zeus@example.test", status: "active" },
      state: "remediation", pendingSteps: ["enroll_mfa"], nextStep: "enroll_mfa", welcomeHostsMfa,
    });
    expect(toSessionView(me("customer", true), null, false)).toEqual({ status: "remediation", role: "customer", nextStep: "enroll_mfa", welcomeHostsMfa: true });
    expect(toSessionView(me("customer", false), null, false)).toEqual({ status: "remediation", role: "customer", nextStep: "enroll_mfa" });
    expect(toSessionView(me("staff", true), null, false)).toEqual({ status: "remediation", role: "staff", nextStep: "enroll_mfa" });
  });
  it("full session: transition and entry screens redirect home; role gates", () => {
    expect(decideRoute("transition", "/mfa", full("customer"))).toEqual({ kind: "redirect", to: "/" });
    expect(decideRoute("public", "/sign-in", full("admin"))).toEqual({ kind: "redirect", to: "/admin" });
    expect(decideRoute("public", "/privacy", full("customer"))).toEqual({ kind: "render" });
    expect(decideRoute("customer", "/orders", full("customer"))).toEqual({ kind: "render" });
    expect(decideRoute("staff", "/admin", full("customer"))).toEqual({ kind: "not-found" });
    expect(decideRoute("staff", "/admin", full("staff"))).toEqual({ kind: "render" });
    expect(decideRoute("admin", "/admin/siem", full("staff"))).toEqual({ kind: "not-found" });
    expect(decideRoute("admin", "/admin/siem", full("admin"))).toEqual({ kind: "render" });
  });
  it("07.1 D2: staff/admin on the bare / go to the console unless this tab chose the customer portal", () => {
    for (const role of ["staff", "admin"] as const) {
      expect(decideRoute("customer", "/", full(role))).toEqual({ kind: "redirect", to: "/admin" });
      expect(decideRoute("customer", "/", full(role), { customerPortalChosen: false })).toEqual({ kind: "redirect", to: "/admin" });
      expect(decideRoute("customer", "/", full(role), { customerPortalChosen: true })).toEqual({ kind: "render" });
      // Other customer routes stay reachable (staff may view customer pages); the console itself renders (no loop).
      expect(decideRoute("customer", "/orders/01H", full(role))).toEqual({ kind: "render" });
      expect(decideRoute("staff", "/admin", full(role))).toEqual({ kind: "render" });
    }
    expect(decideRoute("customer", "/", full("customer"))).toEqual({ kind: "render" });
    expect(decideRoute("customer", "/", full("customer"), { customerPortalChosen: true })).toEqual({ kind: "render" });
  });
  it("server unavailable never renders protected screens", () => {
    expect(decideRoute("customer", "/orders", { status: "error" })).toEqual({ kind: "unavailable" });
    expect(decideRoute("public", "/sign-in", { status: "error" })).toEqual({ kind: "render" });
  });
  it("increment 23 (LA4): choose_mfa_method renders /mfa/choose and cannot reach data or other transition routes", () => {
    const choosing: SessionView = { status: "remediation", role: "customer", nextStep: "choose_mfa_method", welcomeHostsMfa: true };
    expect(stepPath("choose_mfa_method")).toBe("/mfa/choose");
    expect(stepPath("choose_mfa_method", true)).toBe("/mfa/choose");
    expect(decideRoute("transition", "/mfa/choose", choosing)).toEqual({ kind: "render" });
    for (const [access, path] of [
      ["customer", "/"],
      ["customer", "/orders"],
      ["customer", "/account/security"],
      ["staff", "/admin"],
      ["admin", "/admin/settings/sign-in-verification"],
      ["public", "/sign-in"],
      ["transition", "/mfa"],
      ["transition", "/mfa/enrol"],
      ["transition", "/welcome"],
    ] as const) {
      expect(decideRoute(access, path, choosing)).toEqual({ kind: "redirect", to: "/mfa/choose" });
    }
    expect(safeNextPath("/mfa/choose")).toBeNull();
  });
  it("safeNextPath rejects open redirects and auth screens", () => {
    for (const bad of ["https://evil.example.test", "//evil.example.test", "/\\evil", "javascript:alert(1)", "/sign-in", "/mfa", "/x\u0000"]) expect(safeNextPath(bad)).toBeNull();
    expect(safeNextPath("/orders/01H?tab=files")).toBe("/orders/01H?tab=files");
  });
});
