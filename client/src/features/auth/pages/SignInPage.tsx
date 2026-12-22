import { UserPlus } from "lucide-react";
import { useState, type FormEvent } from "react";
import { Link, useSearch } from "wouter";
import type { TransitionStep } from "@shared/domain";
import { useAuthApi } from "@/lib/authApi";
import { errorMessage, safeError } from "@/lib/trpc";
import { CustomerMaintenanceSlot, SsoSignInSlot } from "@/app/slots";
import { PwaInstallEntry } from "@/app/PwaInstallEntry";
import { Button, Callout, Field, Input, Skeleton } from "@/ui";
import { RateLimitCountdown } from "@/lib/RateLimitCountdown";
import { AuthLayout } from "../components/AuthLayout";
import { FormError, PasswordInput, SessionRefreshRetry, useFocusOnError } from "../components/bits";
import { useContinueAfterAuth } from "../useAuthNavigation";

export const SIGN_IN_FAILED = "The email or password is incorrect, or the account can't sign in right now.";

export default function SignInPage() {
  const api = useAuthApi();
  const search = useSearch();
  const proceed = useContinueAfterAuth();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  /** D7: the raw failure, so a rate-limited response can show its authoritative retry countdown. */
  const [failure, setFailure] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const [signedInStep, setSignedInStep] = useState<{ nextStep: TransitionStep | null } | null>(null);
  const [refreshError, setRefreshError] = useState<string | null>(null);
  const [refreshAttempt, setRefreshAttempt] = useState(0);
  const [retrying, setRetrying] = useState(false);
  const errorRef = useFocusOnError(error);
  const reason = new URLSearchParams(search).get("reason");

  const continueAfterSignIn = async (nextStep: TransitionStep | null) => {
    setRetrying(true);
    try {
      await proceed(nextStep);
    } catch (err) {
      setRefreshError(`You're signed in, but we couldn't load your session to continue. ${errorMessage(err, "Try again.")}`);
      setRefreshAttempt((n) => n + 1);
    } finally {
      setRetrying(false);
    }
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setError(null);
    if (!email.trim() || !password) {
      setError("Enter your email and password.");
      return;
    }
    setFailure(null);
    setBusy(true);
    let nextStep: TransitionStep | null;
    try {
      const result = await api.signIn({ email: email.trim(), password });
      setPassword("");
      nextStep = result.nextStep;
    } catch (err) {
      setFailure(err);
      const safe = safeError(err);
      const code = safe?.domainCode;
      // Uniform, non-enumerating message for credential failures; pass through rate-limit/maintenance messages.
      setError(code === "RATE_LIMITED" || code === "MAINTENANCE" || safe?.reasonCode === "CUSTOMER_MAINTENANCE" || code === "UNAVAILABLE" ? errorMessage(err) : SIGN_IN_FAILED);
      setBusy(false);
      return;
    }
    setBusy(false);
    setSignedInStep({ nextStep });
    await continueAfterSignIn(nextStep);
  };

  return (
    <AuthLayout
      showcase
      title="Sign in"
      description="Welcome back. Sign in to manage your orders, files and messages."
      below={
        <div className="flex flex-col gap-4">
          <section
            aria-labelledby="new-to-readypackets-heading"
            className="rounded-2xl border border-line bg-surface p-5 text-center shadow-[var(--shadow-card)] sm:p-6 rp-forced-border"
          >
            <h2 id="new-to-readypackets-heading" className="text-lg font-semibold tracking-tight text-ink">
              New to ReadyPackets?
            </h2>
            <p className="mt-1 text-sm text-body">
              Set up your customer portal account to place orders and manage your files.
            </p>
            <Button
              asChild
              variant="secondary"
              size="lg"
              block
              className="mt-4 border-2 border-action text-action hover:bg-action-soft"
            >
              <Link href="/register">
                <UserPlus aria-hidden="true" />
                Create an account
              </Link>
            </Button>
          </section>
          <div className="empty:hidden">
            <PwaInstallEntry />
          </div>
        </div>
      }
    >
      {reason === "idle" ? (
        <Callout tone="info" className="mb-4">
          You were signed out after a period of inactivity.
        </Callout>
      ) : null}
      <CustomerMaintenanceSlot />
      {signedInStep ? (
        refreshError ? (
          <SessionRefreshRetry
            message={refreshError}
            attempt={refreshAttempt}
            retrying={retrying}
            onRetry={() => void continueAfterSignIn(signedInStep.nextStep)}
          />
        ) : (
          <div role="status" aria-label="Continuing">
            <Skeleton lines={2} />
          </div>
        )
      ) : (
        <>
          <FormError message={error} focusRef={errorRef} />
          <RateLimitCountdown error={failure} />
          <form onSubmit={submit} noValidate className="flex flex-col gap-5">
            <Field label="Email">
              <Input type="email" name="email" autoComplete="username" inputMode="email" autoCapitalize="none" spellCheck={false} value={email} onChange={(e) => setEmail(e.target.value)} maxLength={254} required />
            </Field>
            <Field
              label="Password"
              labelAside={
                <Link href="/forgot-password" className="font-medium text-action underline-offset-2 hover:underline">
                  Forgot password?
                </Link>
              }
            >
              <PasswordInput name="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} maxLength={1024} required />
            </Field>
            <Button type="submit" size="lg" block loading={busy}>
              Sign in
            </Button>
          </form>
        </>
      )}
      {/* Renders nothing unless single sign-on is configured and enabled. */}
      <div className="mt-4 empty:hidden">
        <SsoSignInSlot next={new URLSearchParams(search).get("next") ?? undefined} />
      </div>
      <p className="mt-5 text-xs text-muted">Every account is protected by multi-factor authentication.</p>
    </AuthLayout>
  );
}
