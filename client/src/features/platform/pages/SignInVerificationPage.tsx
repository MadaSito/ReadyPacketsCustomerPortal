import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { MFA_METHODS } from "@shared/mfaMethod";
import { MFA_METHOD_DESCRIPTIONS, MFA_METHOD_LABELS, type MfaMethod } from "@/lib/mfaMethod";
import { useTRPC } from "@/lib/trpc";
import { Button, Callout, Card, ErrorState, Field, PageHeader, Select, Skeleton } from "@/ui";
import { PlatformNav } from "../PlatformNav";
import { useGuarded } from "../useGuarded";

const OPTIONS = MFA_METHODS.map((value) => ({
  value,
  label: MFA_METHOD_LABELS[value],
}));

export function SignInVerificationView({
  current,
  pending,
  onSave,
}: {
  current: MfaMethod;
  pending: boolean;
  onSave: (method: MfaMethod) => Promise<void>;
}) {
  const [draft, setDraft] = useState<MfaMethod | null>(null);
  const selected = draft ?? current;
  const dirty = selected !== current;

  return (
    <Card
      title="Sign-in verification"
      description="Choose how new customer accounts verify their sign-in. Changing this default does not change existing users."
    >
      <form
        className="space-y-5"
        onSubmit={(event) => {
          event.preventDefault();
          if (dirty && !pending) {
            void onSave(selected).then(() => setDraft(null));
          }
        }}
      >
        <Field
          label="Default for new customers"
          hint="Applied when a new customer account is created or invited. You can still change any individual account later."
        >
          <Select
            options={OPTIONS}
            value={selected}
            disabled={pending}
            onChange={(event) => setDraft(event.target.value as MfaMethod)}
          />
        </Field>

        <dl className="space-y-2 rounded-[var(--radius-control)] border border-line bg-surface-soft p-3 text-sm">
          {MFA_METHODS.map((method) => (
            <div key={method} className="space-y-0.5">
              <dt className="font-medium text-ink">{MFA_METHOD_LABELS[method]}</dt>
              <dd className="text-body">{MFA_METHOD_DESCRIPTIONS[method]}</dd>
            </div>
          ))}
        </dl>

        <Callout tone="warning" title="Security note">
          <p>
            E-mail codes are weaker than an authenticator app or passkey because anyone who can read a user&apos;s inbox can read the code.
          </p>
          <p className="mt-1">
            Administrators always use an authenticator app or passkey, and any account that has been set to use e-mail codes cannot be made an administrator.
          </p>
        </Callout>

        <div className="flex flex-wrap items-center gap-3">
          <Button type="submit" loading={pending} disabled={!dirty}>
            Save default
          </Button>
          {!dirty ? <span className="text-sm text-muted">Saved: {MFA_METHOD_LABELS[current]}.</span> : null}
        </div>
      </form>
    </Card>
  );
}

export default function SignInVerificationPage() {
  const trpc = useTRPC();
  const client = useQueryClient();
  const guarded = useGuarded();
  const query = useQuery(trpc.identity.admin.mfaDefault.get.queryOptions());
  const set = useMutation(trpc.identity.admin.mfaDefault.set.mutationOptions());

  return (
    <>
      <PageHeader
        title="Sign-in verification"
        description="Set the default second-factor verification method for new customer accounts."
      />
      <PlatformNav />
      <Callout tone="info" className="mb-6">
        Changes need verification and are recorded in the audit log.
      </Callout>
      {query.isPending ? (
        <div aria-busy="true"><Skeleton lines={4} /></div>
      ) : query.error ? (
        <ErrorState error={query.error} onRetry={() => void query.refetch()} />
      ) : (
        <SignInVerificationView
          current={query.data.method}
          pending={set.isPending}
          onSave={async (method) => {
            await guarded(
              () => set.mutateAsync({ method }),
              {
                success: `Default verification method set to ${MFA_METHOD_LABELS[method]}`,
                failure: "The default verification method was not changed",
                reason: "Changing the default sign-in verification method needs verification.",
              },
            );
            await client.invalidateQueries({ queryKey: trpc.identity.admin.mfaDefault.get.queryKey() });
          }}
        />
      )}
    </>
  );
}
