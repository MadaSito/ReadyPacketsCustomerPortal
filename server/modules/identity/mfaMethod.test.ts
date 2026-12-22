/**
 * Increment 17 — pure rules on the identity side: transitions for every combination of role, account source,
 * stored method, session sign-in method, address verification, enrolment, recorded proof and recovery state;
 * session proof acceptance and combination; the new-account method rule. No database.
 */
import { describe, expect, it } from "vitest";
import { TRANSITION_STEPS, type AuthMethod, type TransitionStep, type UserRole } from "../../../shared/domain.js";
import { MFA_METHODS, effectiveMfaMethod, firstChoiceOffer, type MfaMethod, type MfaProof } from "../../../shared/mfaMethod.js";
import { deriveSteps, effectiveMethodOf, mfaFacts, proofAccepted } from "./transitions.js";
import { acceptedProofs, combineProof } from "./sessions.js";
import { initialChoicePending, initialMfaMethod, mfaSettingsNotices } from "./mfaMethod.js";
import { IDENTITY_MAIL_TEMPLATES } from "./mail.js";
import { EMAIL_CODE_MAIL_TEMPLATE } from "../../../shared/emailCodeMail.js";

const ROLES: UserRole[] = ["customer", "staff", "admin"];
const SOURCES: AuthMethod[] = ["local", "entra"];
const PROOFS: (MfaProof | null | "none")[] = ["none", null, "strong", "email"];
const T = new Date("2026-12-09T10:00:00.000Z");

/** main's derivation (before increment 17), used as the reference for Entra sessions. */
function mainSteps(f: { emailVerified: boolean; mustChangePassword: boolean; mfaEnrolled: boolean; ack: boolean; verified: boolean; entra: boolean }): TransitionStep[] {
  const pending = new Set<TransitionStep>();
  if (!f.emailVerified) pending.add("verify_email");
  if (f.mfaEnrolled && !f.verified) pending.add("mfa_challenge");
  const waiver = f.entra && f.verified && !f.mustChangePassword;
  if (!f.mfaEnrolled && !waiver) pending.add("enroll_mfa");
  if (f.mfaEnrolled && !f.ack && !waiver) pending.add("acknowledge_recovery_codes");
  if (f.mustChangePassword) pending.add("change_password");
  return TRANSITION_STEPS.filter((s) => pending.has(s));
}

type Combo = {
  role: UserRole; authSource: AuthMethod; mfaMethod: MfaMethod; sessionAuth: AuthMethod; emailVerified: boolean;
  authenticatorEnrolled: boolean; proof: MfaProof | null | "none"; recoveryPending: boolean; ack: boolean; mustChangePassword: boolean;
};

function* combos(): Generator<Combo> {
  for (const role of ROLES) for (const authSource of SOURCES) for (const mfaMethod of MFA_METHODS) for (const sessionAuth of SOURCES)
    for (const emailVerified of [false, true]) for (const authenticatorEnrolled of [false, true]) for (const proof of PROOFS)
      for (const recoveryPending of [false, true]) for (const ack of [false, true]) for (const mustChangePassword of [false, true])
        yield { role, authSource, mfaMethod, sessionAuth, emailVerified, authenticatorEnrolled, proof, recoveryPending, ack, mustChangePassword };
}

function stepsOf(c: Combo) {
  const facts = mfaFacts({
    user: { role: c.role, authSource: c.authSource, mfaMethod: c.mfaMethod, emailVerifiedAt: c.emailVerified ? T : null, mustChangePassword: c.mustChangePassword },
    session: { mfaVerifiedAt: c.proof === "none" ? null : T, mfaProof: c.proof === "none" ? null : c.proof, authMethod: c.sessionAuth },
    authenticatorEnrolled: c.authenticatorEnrolled,
    recoveryCodesAcknowledged: c.ack,
    recoveryCodesPending: c.recoveryPending,
  });
  return { facts, steps: deriveSteps(facts) };
}

describe("increment 17: effective method (one shared rule)", () => {
  it("administrators and external accounts are always authenticator; others use the stored value", () => {
    for (const role of ROLES) for (const authSource of SOURCES) for (const mfaMethod of MFA_METHODS) {
      const expected = role === "admin" || authSource !== "local" ? "authenticator" : mfaMethod;
      expect(effectiveMfaMethod({ role, authSource, mfaMethod })).toBe(expected);
      expect(effectiveMethodOf({ role, authSource, mfaMethod })).toBe(expected);
    }
  });
  it("missing fields fail safe to authenticator", () => {
    expect(effectiveMethodOf({ role: "customer", mfaMethod: "email" })).toBe("authenticator");
    expect(effectiveMethodOf({ role: "customer", authSource: "local" })).toBe("authenticator");
  });
});

describe("increment 17: proof acceptance", () => {
  it("strong always; e-mail only for a local session whose effective method allows it; null/unknown never", () => {
    for (const effective of MFA_METHODS) for (const auth of SOURCES) {
      expect(proofAccepted("strong", effective, auth)).toBe(true);
      expect(proofAccepted("email", effective, auth)).toBe(effective !== "authenticator" && auth === "local");
      expect(proofAccepted(null, effective, auth)).toBe(false);
      expect(proofAccepted(undefined, effective, auth)).toBe(false);
      expect(proofAccepted("totp" as unknown as MfaProof, effective, auth)).toBe(false);
    }
  });
  it("combineProof: an e-mail proof never re-labels a strong session; strong upgrades", () => {
    expect(combineProof("strong", "email")).toBe("strong");
    expect(combineProof("email", "strong")).toBe("strong");
    expect(combineProof(null, "email")).toBe("email");
    expect(combineProof(undefined, "strong")).toBe("strong");
    expect(combineProof("email", "email")).toBe("email");
  });
  it("acceptedProofs hides e-mail-derived timestamps once the effective method is authenticator (admin, external, stored)", () => {
    const session = { mfaVerifiedAt: T, stepUpAt: T, mfaProof: "email" as const, stepUpProof: "email" as const, authMethod: "local" as const };
    expect(acceptedProofs(session, { role: "customer", authSource: "local", mfaMethod: "both" })).toEqual({ mfaVerifiedAt: T, stepUpAt: T, mfaProof: "email", stepUpProof: "email" });
    for (const user of [
      { role: "admin" as const, authSource: "local" as const, mfaMethod: "both" as const },
      { role: "customer" as const, authSource: "entra" as const, mfaMethod: "email" as const },
      { role: "staff" as const, authSource: "local" as const, mfaMethod: "authenticator" as const },
    ]) {
      expect(acceptedProofs(session, user)).toEqual({ mfaVerifiedAt: null, stepUpAt: null, mfaProof: null, stepUpProof: null });
    }
    // Strong MFA with an e-mail step-up: verified stays, the step-up freshness is dropped for an authenticator account.
    expect(acceptedProofs({ ...session, mfaProof: "strong" }, { role: "admin", authSource: "local", mfaMethod: "authenticator" }))
      .toEqual({ mfaVerifiedAt: T, stepUpAt: null, mfaProof: "strong", stepUpProof: null });
    // Timestamps without a proof never count.
    expect(acceptedProofs({ ...session, mfaProof: null, stepUpProof: null }, { role: "customer", authSource: "local", mfaMethod: "both" }).mfaVerifiedAt).toBeNull();
    // E-mail proof on an Entra session never counts.
    expect(acceptedProofs({ ...session, authMethod: "entra" }, { role: "customer", authSource: "local", mfaMethod: "email" }).mfaVerifiedAt).toBeNull();
  });
});

describe("increment 17: transitions for every combination", () => {
  it("invariants hold for all combinations", () => {
    let n = 0;
    for (const c of combos()) {
      n += 1;
      const { facts, steps } = stepsOf(c);
      const indices = steps.map((s) => TRANSITION_STEPS.indexOf(s));
      expect([...indices].sort((a, b) => a - b)).toEqual(indices);
      expect(steps.includes("verify_email")).toBe(!c.emailVerified);
      expect(steps.includes("change_password")).toBe(c.mustChangePassword);
      expect(steps.includes("mfa_challenge") && steps.includes("enroll_mfa")).toBe(false);
      const effective = c.sessionAuth === "local" ? effectiveMfaMethod(c) : "authenticator";
      expect(facts.effectiveMethod).toBe(effective);
      if (c.sessionAuth === "entra") {
        // R9: Entra sessions behave exactly as on main (e-mail never counts).
        expect(steps).toEqual(mainSteps({
          emailVerified: c.emailVerified, mustChangePassword: c.mustChangePassword, mfaEnrolled: c.authenticatorEnrolled, ack: c.ack,
          verified: c.proof === "strong", entra: true,
        }));
        continue;
      }
      const verified = c.proof === "strong" || (c.proof === "email" && effective !== "authenticator");
      expect(facts.sessionMfaVerified).toBe(verified);
      // enroll_mfa only for an effective authenticator account with nothing enrolled — never because of e-mail.
      expect(steps.includes("enroll_mfa")).toBe(effective === "authenticator" && !c.authenticatorEnrolled);
      // mfa_challenge pending until an accepted proof, whenever a permitted factor exists or follows verify_email.
      const factorExists = (effective !== "email" && c.authenticatorEnrolled) || effective !== "authenticator";
      expect(steps.includes("mfa_challenge")).toBe(!verified && factorExists);
      // R12: acknowledgement only from an unacknowledged set, only on a strong-proof session, never for `email`.
      expect(steps.includes("acknowledge_recovery_codes")).toBe(
        c.recoveryPending && c.authenticatorEnrolled && c.proof === "strong" && effective !== "email",
      );
      // An e-mail-proof session is not verified when the effective method is authenticator.
      if (c.proof === "email" && effective === "authenticator") expect(steps.some((s) => s === "mfa_challenge" || s === "enroll_mfa")).toBe(true);
      // mfaEnrolled = authenticator factor (if allowed) or the verified e-mail factor.
      expect(facts.mfaEnrolled).toBe((effective !== "email" && c.authenticatorEnrolled) || (effective !== "authenticator" && c.emailVerified));
    }
    expect(n).toBe(3 * 2 * 3 * 2 * 2 * 2 * 4 * 2 * 2 * 2);
  });

  it("an unverified e-mail/both account gets verify_email then the e-mail challenge, never QR enrolment", () => {
    for (const mfaMethod of ["email", "both"] as const) {
      const base: Combo = { role: "customer", authSource: "local", mfaMethod, sessionAuth: "local", emailVerified: false, authenticatorEnrolled: false, proof: "none", recoveryPending: false, ack: false, mustChangePassword: false };
      expect(stepsOf(base).steps).toEqual(["verify_email", "mfa_challenge"]);
      expect(stepsOf({ ...base, emailVerified: true }).steps).toEqual(["mfa_challenge"]);
      expect(stepsOf({ ...base, emailVerified: true, proof: "email" }).steps).toEqual([]);
    }
  });

  it("`both` with an app: either proof verifies; the recovery acknowledgement waits for a strong-proof session", () => {
    const base: Combo = { role: "staff", authSource: "local", mfaMethod: "both", sessionAuth: "local", emailVerified: true, authenticatorEnrolled: true, proof: "email", recoveryPending: true, ack: false, mustChangePassword: false };
    expect(stepsOf(base).steps).toEqual([]);
    expect(stepsOf({ ...base, proof: "strong" }).steps).toEqual(["acknowledge_recovery_codes"]);
  });

  it("promoted administrator holding an e-mail-proof session must prove again or enrol", () => {
    const base: Combo = { role: "admin", authSource: "local", mfaMethod: "both", sessionAuth: "local", emailVerified: true, authenticatorEnrolled: false, proof: "email", recoveryPending: false, ack: false, mustChangePassword: false };
    expect(stepsOf(base).steps).toEqual(["enroll_mfa"]);
    expect(stepsOf({ ...base, authenticatorEnrolled: true }).steps).toEqual(["mfa_challenge"]);
  });
});

describe("increment 17: method stored for a new account", () => {
  it("the default applies only to new local customers created by registration, admin create or import", () => {
    for (const origin of ["register", "admin", "import"]) {
      for (const def of MFA_METHODS) expect(initialMfaMethod({ role: "customer", origin, defaultMethod: def })).toBe(def);
    }
  });
  it("an explicit (import) value wins for a new customer; anything unknown becomes authenticator", () => {
    expect(initialMfaMethod({ role: "customer", origin: "import", defaultMethod: "email", explicit: "both" })).toBe("both");
    expect(initialMfaMethod({ role: "customer", origin: "import", defaultMethod: "email", explicit: "sms" as MfaMethod })).toBe("authenticator");
  });
  it("staff, administrators, SSO just-in-time, bootstrap and demo accounts are always authenticator", () => {
    for (const role of ["staff", "admin"] as const) for (const origin of ["admin", "register", "import"]) {
      expect(initialMfaMethod({ role, origin, defaultMethod: "both", explicit: "email" })).toBe("authenticator");
    }
    for (const origin of ["sso_jit", "bootstrap_admin", "demo_seed", "something_new"]) {
      expect(initialMfaMethod({ role: "customer", origin, defaultMethod: "both", explicit: "email" })).toBe("authenticator");
    }
  });
});

describe("increment 17: e-mail code template", () => {
  const template = IDENTITY_MAIL_TEMPLATES.find((t) => t.key === EMAIL_CODE_MAIL_TEMPLATE)!;
  const vars = { name: "Zeus", code: "CODE-PLACEHOLDER", minutes: 10 };
  it("declares exactly name/code/minutes with code sensitive", () => {
    expect(template).toBeDefined();
    expect([...template.vars].sort()).toEqual(["code", "minutes", "name"]);
    expect(template.sensitiveVars).toEqual(["code"]);
  });
  it("subject never carries the code; body has the code, lifetime and the two warnings, and no links", () => {
    expect(template.subject(vars)).not.toContain(vars.code);
    const text = template.text(vars);
    expect(text).toContain(vars.code);
    expect(text).toContain("10 minutes");
    expect(text).toContain("If you did not try to sign in, change your password.");
    expect(text).toContain("ReadyPackets staff will never ask for this code.");
    expect(text).not.toMatch(/https?:\/\//);
  });
});

describe("increment 23: first-sign-in choice (pure rules)", () => {
  const choosingUser: { role: "customer"; authSource: "local"; mfaMethod: "authenticator"; emailVerifiedAt: Date | null; mustChangePassword: boolean; mfaChoicePendingSince: Date | null } = { role: "customer", authSource: "local", mfaMethod: "authenticator", emailVerifiedAt: T, mustChangePassword: false, mfaChoicePendingSince: T };
  const facts = (over: { session?: Parameters<typeof mfaFacts>[0]["session"]; user?: Partial<typeof choosingUser>; methods?: MfaMethod[] } = {}) => mfaFacts({
    user: { ...choosingUser, ...over.user },
    session: over.session ?? { mfaVerifiedAt: null, mfaProof: null, authMethod: "local" },
    authenticatorEnrolled: false,
    recoveryCodesAcknowledged: false,
    customerMethods: over.methods ?? ["authenticator", "email"],
  });

  it("initialChoicePending: only new customers from default origins with S1 = choose and no explicit method", () => {
    expect(initialChoicePending({ role: "customer", origin: "register", defaultMethod: "choose" })).toBe(true);
    expect(initialChoicePending({ role: "customer", origin: "admin", defaultMethod: "choose" })).toBe(true);
    expect(initialChoicePending({ role: "customer", origin: "register", defaultMethod: "email" })).toBe(false);
    expect(initialChoicePending({ role: "customer", origin: "register", defaultMethod: "choose", explicit: "both" })).toBe(false);
    expect(initialChoicePending({ role: "staff", origin: "admin", defaultMethod: "choose" })).toBe(false);
    expect(initialChoicePending({ role: "customer", origin: "test", defaultMethod: "choose" })).toBe(false);
  });

  it("firstChoiceOffer: the step needs two methods from database facts; mail readiness only marks availability", () => {
    expect(firstChoiceOffer({ allowed: ["authenticator", "email"], emailVerified: true })).toEqual({
      methods: [{ method: "authenticator", available: true, unavailableReason: null }, { method: "email", available: true, unavailableReason: null }], stepRequired: true,
    });
    expect(firstChoiceOffer({ allowed: ["authenticator", "email"], emailVerified: true, mailReady: false }).methods[1]).toEqual({ method: "email", available: false, unavailableReason: "MAIL_NOT_READY" });
    expect(firstChoiceOffer({ allowed: ["authenticator", "email"], emailVerified: true, mailReady: false }).stepRequired).toBe(true);
    expect(firstChoiceOffer({ allowed: ["authenticator", "email"], emailVerified: false }).stepRequired).toBe(false);
    expect(firstChoiceOffer({ allowed: ["authenticator"], emailVerified: true })).toEqual({ methods: [{ method: "authenticator", available: true, unavailableReason: null }], stepRequired: false });
    // L1: "both" is never a first choice.
    expect(firstChoiceOffer({ allowed: ["authenticator", "email", "both"], emailVerified: true }).methods.map((m) => m.method)).toEqual(["authenticator", "email"]);
  });

  it("deriveSteps: choose_mfa_method replaces the MFA steps until this session holds a first choice", () => {
    expect(deriveSteps(facts())).toEqual(["choose_mfa_method"]);
    expect(deriveSteps(facts({ methods: ["authenticator"] }))).toEqual(["enroll_mfa"]);
    expect(deriveSteps(facts({ user: { emailVerifiedAt: null } }))[0]).toBe("verify_email");
    expect(deriveSteps(facts({ session: { mfaVerifiedAt: null, mfaProof: null, authMethod: "local", mfaPendingKind: "first_choice", mfaPendingMethod: "authenticator" } }))).toEqual(["enroll_mfa"]);
    const email = facts({ session: { mfaVerifiedAt: null, mfaProof: null, authMethod: "local", mfaPendingKind: "first_choice", mfaPendingMethod: "email" } });
    expect(email.effectiveMethod).toBe("email");
    expect(deriveSteps(email)).toEqual(["mfa_challenge"]);
    // A self_change value never changes derivation; an Entra session never chooses.
    expect(deriveSteps(facts({ session: { mfaVerifiedAt: null, mfaProof: null, authMethod: "local", mfaPendingKind: "self_change", mfaPendingMethod: "email" } }))).toEqual(["choose_mfa_method"]);
    expect(deriveSteps(facts({ session: { mfaVerifiedAt: null, mfaProof: null, authMethod: "entra" } }))).not.toContain("choose_mfa_method");
    // Not choosing (NULL marker, as after the 0020 upgrade) → exactly today's steps.
    expect(deriveSteps(facts({ user: { mfaChoicePendingSince: null } }))).toEqual(["enroll_mfa"]);
  });

  it("mfaSettingsNotices (LA3)", () => {
    const n = (i: Partial<Parameters<typeof mfaSettingsNotices>[0]>) => mfaSettingsNotices({ defaultMethod: "authenticator", customerMethods: ["authenticator", "email"], customerSelfChange: false, mailReady: true, ...i }).map((x) => x.code);
    expect(n({})).toEqual([]);
    expect(n({ defaultMethod: "choose", customerMethods: ["authenticator"] })).toEqual(["CHOICE_SINGLE_METHOD"]);
    expect(n({ mailReady: false })).toEqual(["EMAIL_MAIL_NOT_READY"]);
    expect(n({ customerMethods: ["authenticator"], mailReady: false })).toEqual([]);
    expect(n({ customerSelfChange: true, customerMethods: ["authenticator"] })).toEqual(["SELF_CHANGE_NOTHING_TO_SWITCH"]);
  });
});
