import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { MFA_METHODS } from "@shared/mfaMethod";
import {
  MFA_DEFAULT_METHOD_LABELS,
  MFA_METHOD_DESCRIPTIONS,
  MFA_METHOD_LABELS,
  type MfaDefaultMethod,
  type MfaMethod,
  type SignInVerificationSettings,
} from "@/lib/mfaMethod";
import { useTRPC, useTRPCClient } from "@/lib/trpc";
import { Button, Callout, Card, Checkbox, ErrorState, Field, PageHeader, Select, Skeleton, Switch } from "@/ui";
import { PlatformNav } from "../PlatformNav";
import { useGuarded } from "../useGuarded";

const DEFAULT_OPTIONS: Array<{ value: MfaDefaultMethod; label: string }> = [
  ...MFA_METHODS.map((value) => ({
    value: value as MfaDefaultMethod,
    label: MFA_METHOD_LABELS[value],
  })),
  {
    value: "choose",
    label: MFA_DEFAULT_METHOD_LABELS.choose,
  },
];

export interface SignInVerificationSaveInput {
  method: MfaDefaultMethod;
  customerMethods: MfaMethod[];
  customerSelfChange: boolean;
}

function sameMethods(a: readonly MfaMethod[], b: readonly MfaMethod[]): boolean {
  if (a.length !== b.length) return false;
  const setA = new Set(a);
  return b.every((item) => setA.has(item));
}

function normalizeSettings(raw: unknown): SignInVerificationSettings {
  const data = (raw ?? {}) as Partial<SignInVerificationSettings> & { method?: MfaDefaultMethod };
  const defaultMethod: MfaDefaultMethod = data.defaultMethod ?? data.method ?? "authenticator";
  const customerMethods: MfaMethod[] =
    Array.isArray(data.customerMethods) && data.customerMethods.length > 0
      ? data.customerMethods
      : ["authenticator", "email"];
  return {
    method: defaultMethod,
    defaultMethod,
    customerMethods,
    customerSelfChange: Boolean(data.customerSelfChange),
    notices: Array.isArray(data.notices) ? data.notices : [],
    customersWaitingToChoose: typeof data.customersWaitingToChoose === "number" ? data.customersWaitingToChoose : 0,
  };
}

export function SignInVerificationView({
  settings,
  pending,
  onSave,
}: {
  settings: SignInVerificationSettings;
  pending: boolean;
  onSave: (input: SignInVerificationSaveInput) => Promise<void>;
}) {
  const [draftMethod, setDraftMethod] = useState<MfaDefaultMethod | null>(null);
  const [draftCustomerMethods, setDraftCustomerMethods] = useState<MfaMethod[] | null>(null);
  const [draftSelfChange, setDraftSelfChange] = useState<boolean | null>(null);

  const selectedMethod = draftMethod ?? settings.defaultMethod;
  const selectedCustomerMethods = draftCustomerMethods ?? settings.customerMethods;
  const selectedSelfChange = draftSelfChange ?? settings.customerSelfChange;

  const dirty =
    selectedMethod !== settings.defaultMethod ||
    !sameMethods(selectedCustomerMethods, settings.customerMethods) ||
    selectedSelfChange !== settings.customerSelfChange;

  const toggleCustomerMethod = (method: MfaMethod, checked: boolean) => {
    if (method === "authenticator") return;
    const base = new Set<MfaMethod>(selectedCustomerMethods);
    base.add("authenticator");
    if (checked) {
      base.add(method);
    } else {
      base.delete(method);
    }
    const ordered = MFA_METHODS.filter((m) => base.has(m));
    setDraftCustomerMethods(ordered);
  };

  return (
    <Card
      title="Sign-in verification"
      description="Choose how new customer accounts verify their sign-in and whether customers can choose or change their own method. Changing these settings does not change existing users' stored methods."
    >
      <form
        className="space-y-6"
        onSubmit={(event) => {
          event.preventDefault();
          if (dirty && !pending) {
            void onSave({
              method: selectedMethod,
              customerMethods: selectedCustomerMethods,
              customerSelfChange: selectedSelfChange,
            }).then(() => {
              setDraftMethod(null);
              setDraftCustomerMethods(null);
              setDraftSelfChange(null);
            });
          }
        }}
      >
        <div className="rounded-[var(--radius-control)] border border-line bg-surface-soft px-4 py-3 text-sm text-body">
          Customers waiting to choose at first sign-in:{" "}
          <strong className="tabular-nums text-ink">{settings.customersWaitingToChoose}</strong>
        </div>

        {settings.notices.length > 0 ? (
          <div className="space-y-2" aria-live="polite">
            {settings.notices.map((notice) => (
              <Callout key={notice.code} tone="warning">
                {notice.message}
              </Callout>
            ))}
          </div>
        ) : null}

        <Field
          label="Default for new customers"
          hint="Applied when a new customer account is created or invited. You can still change any individual account later."
        >
          <Select
            options={DEFAULT_OPTIONS}
            value={selectedMethod}
            disabled={pending}
            onChange={(event) => setDraftMethod(event.target.value as MfaDefaultMethod)}
          />
        </Field>

        <fieldset className="space-y-3">
          <legend className="text-sm font-medium text-ink">Methods customers may choose</legend>
          <p className="text-sm text-muted">
            Controls which options are offered at first sign-in and when customers switch on their Security page.
            Authenticator app is always allowed.
          </p>
          <div className="space-y-2">
            {MFA_METHODS.map((method) => {
              const locked = method === "authenticator";
              const checked = locked || selectedCustomerMethods.includes(method);
              return (
                <Checkbox
                  key={method}
                  label={MFA_METHOD_LABELS[method]}
                  description={
                    locked
                      ? `${MFA_METHOD_DESCRIPTIONS[method]} Always enabled.`
                      : MFA_METHOD_DESCRIPTIONS[method]
                  }
                  checked={checked}
                  disabled={locked || pending}
                  onCheckedChange={(next) => toggleCustomerMethod(method, next)}
                />
              );
            })}
          </div>
        </fieldset>

        <div className="border-t border-line pt-4">
          <Switch
            label="Customers can change their own method"
            description="Allow local customer accounts to switch between the enabled methods on their Security page after verifying their identity."
            checked={selectedSelfChange}
            disabled={pending}
            onCheckedChange={(next) => setDraftSelfChange(next)}
          />
        </div>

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
            Save settings
          </Button>
          {!dirty ? (
            <span className="text-sm text-muted">
              Saved: {MFA_DEFAULT_METHOD_LABELS[settings.defaultMethod]}.
            </span>
          ) : null}
        </div>
      </form>
    </Card>
  );
}

interface MfaDefaultProcTree {
  identity?: {
    admin?: {
      mfaDefault?: {
        set?: { mutate: (input: SignInVerificationSaveInput) => Promise<unknown> };
      };
    };
  };
}

export default function SignInVerificationPage() {
  const trpc = useTRPC();
  const trpcClient = useTRPCClient();
  const client = useQueryClient();
  const guarded = useGuarded();
  const query = useQuery(trpc.identity.admin.mfaDefault.get.queryOptions());
  const set = useMutation({
    mutationFn: (input: SignInVerificationSaveInput) => {
      const proc = (trpcClient as unknown as MfaDefaultProcTree).identity?.admin?.mfaDefault?.set;
      if (!proc) throw new Error("identity.admin.mfaDefault.set is not available");
      return proc.mutate(input);
    },
  });

  return (
    <>
      <PageHeader
        title="Sign-in verification"
        description="Set the default second-factor verification method and self-service options for customer accounts."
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
          settings={normalizeSettings(query.data)}
          pending={set.isPending}
          onSave={async (input) => {
            await guarded(
              () => set.mutateAsync(input),
              {
                success: "Sign-in verification settings saved",
                failure: "Sign-in verification settings were not changed",
                reason: "Changing sign-in verification settings needs verification.",
              },
            );
            await client.invalidateQueries({ queryKey: trpc.identity.admin.mfaDefault.get.queryKey() });
          }}
        />
      )}
    </>
  );
}
