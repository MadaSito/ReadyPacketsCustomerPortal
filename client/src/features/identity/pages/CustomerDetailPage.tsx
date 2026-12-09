/** /admin/customers/:customerId — customer summary, lifecycle actions, reference history and CUSTOMER_TABS. */
import { useMutation, useQuery } from "@tanstack/react-query";
import { useRef, useState, type FormEvent } from "react";
import { useLocation, useParams } from "wouter";
import { CUSTOMER_TABS } from "@/app/registry";
import { mfaMethodLabel, type MfaMethod } from "@/lib/mfaMethod";
import { useSession } from "@/lib/session";
import { errorMessage, safeError, useTRPC, type useTRPCClient } from "@/lib/trpc";
import {
  Badge, Breadcrumbs, Button, Callout, Card, ConfirmDialog, DataTable, DateTime, Dialog, DropdownMenu, EmailLink, ErrorState, Field,
  Input, KeyValueList, PageHeader, Select, Skeleton, StepUpCancelledError, Tabs, useStepUp, useToast,
} from "@/ui";
import { NameFields, validateNameParts, type NameErrors, type NameValues } from "../NameFields";
import { PreviewLinkNotice, REFERENCE_REASONS, UserStatusBadge } from "../shared";
import { MoveToTrashDialog } from "@/features/trash/TrashDialogs";
import { StatusDialog, type StatusTarget } from "./StatusActions";

type Detail = Awaited<ReturnType<ReturnType<typeof useTRPCClient>["identity"]["admin"]["customers"]["get"]["query"]>>;
type HistoryRow = Detail["referenceHistory"][number];

/** Increment 09 (D2.7): the visible reason shown next to the disabled button (not a tooltip only). */
export const TRASH_BLOCKED_REASON = "Suspend this account first";
export const MOVE_TO_TRASH_LABEL = "Move to trash";

const TAB_ACCESS = { customer: ["customer", "staff", "admin"], staff: ["staff", "admin"], admin: ["admin"] } as const;

export default function CustomerDetailPage() {
  const { customerId = "" } = useParams<{ customerId: string }>();
  const trpc = useTRPC();
  const toast = useToast();
  const stepUp = useStepUp();
  const { me } = useSession();
  const viewerRole = me?.user.role ?? "staff";
  const isAdmin = viewerRole === "admin";
  const detail = useQuery(trpc.identity.admin.customers.get.queryOptions({ customerId }));
  const setStatus = useMutation(trpc.identity.admin.customers.setStatus.mutationOptions());
  const resend = useMutation(trpc.identity.admin.customers.resendInvitation.mutationOptions());
  const revokeSessions = useMutation(trpc.identity.admin.users.revokeSessions.mutationOptions());
  const [statusTarget, setStatusTarget] = useState<StatusTarget | null>(null);
  const [revokeOpen, setRevokeOpen] = useState(false);
  const [referenceOpen, setReferenceOpen] = useState(false);
  const [nameOpen, setNameOpen] = useState(false);
  const [previewLink, setPreviewLink] = useState<string>();
  const [trashOpen, setTrashOpen] = useState(false);
  const [, navigate] = useLocation();

  const crumbs = (label: string) => <Breadcrumbs items={[{ label: "Customers", href: "/admin/customers" }, { label }]} />;
  if (detail.isPending) {
    return (
      <>
        <PageHeader breadcrumbs={crumbs("Loading")} title="Customer" />
        <div role="status" className="flex flex-col gap-3"><span className="sr-only">Loading customer</span><Skeleton lines={5} /></div>
      </>
    );
  }
  if (!detail.data) {
    return <><PageHeader breadcrumbs={crumbs("Not available")} title="Customer" /><ErrorState error={detail.error} onRetry={() => void detail.refetch()} /></>;
  }
  const { customer, activeSessions, referenceHistory } = detail.data;

  const run = async <T,>(action: () => Promise<T>, success: string): Promise<T | undefined> => {
    try {
      const result = await stepUp.run(action);
      toast.show({ tone: "success", title: success });
      await detail.refetch();
      return result;
    } catch (err) {
      if (err instanceof StepUpCancelledError) return undefined;
      toast.show({ tone: "danger", title: "Action not completed", description: errorMessage(err) });
      throw err;
    }
  };

  const menu = [
    ...(customer.status === "pending_activation"
      ? [{ label: "Resend invitation", onSelect: () => void run(() => resend.mutateAsync({ customerId }), "Invitation sent").then((r) => setPreviewLink(r?.previewLink)).catch(() => undefined) }]
      : []),
    { label: "Edit name", onSelect: () => setNameOpen(true) },
    { label: "Change customer ID", onSelect: () => setReferenceOpen(true) },
    { label: "Sign out all sessions", onSelect: () => setRevokeOpen(true), disabled: activeSessions === 0 },
    "separator" as const,
    ...(customer.status === "active" || customer.status === "pending_activation"
      ? [{ label: "Suspend account", destructive: true, onSelect: () => setStatusTarget("suspended") }]
      : [{ label: "Reactivate account", onSelect: () => setStatusTarget("active") }]),
    ...(customer.status !== "deactivated" ? [{ label: "Deactivate account", destructive: true, onSelect: () => setStatusTarget("deactivated") }] : []),
  ];

  const tabs = CUSTOMER_TABS.filter((tab) => (TAB_ACCESS[tab.access] as readonly string[]).includes(viewerRole));
  const verificationMethod =
    (customer as typeof customer & { mfaMethod?: MfaMethod; effectiveMfaMethod?: MfaMethod }).effectiveMfaMethod ??
    (customer as typeof customer & { mfaMethod?: MfaMethod }).mfaMethod;

  return (
    <>
      <PageHeader
        breadcrumbs={crumbs(customer.name)}
        title={customer.name}
        meta={<span className="flex flex-wrap items-center gap-2"><UserStatusBadge status={customer.status} />{customer.customerRef ? <Badge tone="neutral">{customer.customerRef}</Badge> : null}</span>}
        actions={isAdmin ? <DropdownMenu trigger={<Button variant="secondary">Manage account</Button>} items={menu} align="end" /> : undefined}
      />
      <div className="flex min-w-0 flex-col gap-6">
        <PreviewLinkNotice path={previewLink} what="activation" />
        {customer.mustChangePassword ? <Callout tone="info">The customer must choose a new password at their next sign-in.</Callout> : null}
        <div className="grid min-w-0 gap-6 lg:grid-cols-3">
          <Card title="Summary" className="lg:col-span-2">
            <KeyValueList
              columns={2}
              items={[
                { label: "First name", value: customer.firstName || "—" },
                { label: "Last name", value: customer.lastName || "—" },
                { label: "Preferred name", value: customer.preferredName ?? "—" },
                { label: "E-mail address", value: <EmailLink email={customer.email} /> },
                { label: "E-mail verified", value: customer.emailVerified ? "Yes" : "Not yet" },
                { label: "Customer ID", value: customer.customerRef ? <span className="font-mono [overflow-wrap:anywhere]">{customer.customerRef}</span> : "—" },
                { label: "Created", value: <DateTime value={customer.createdAt} format="datetime" /> },
                { label: "Password set", value: customer.hasPassword ? "Yes" : "No" },
                ...(isAdmin && verificationMethod !== undefined
                  ? [{ label: "Verification method", value: mfaMethodLabel(verificationMethod) }]
                  : []),
                { label: "Active sessions", value: String(activeSessions) },
                ...(customer.statusChangedAt ? [{ label: "Status changed", value: <DateTime value={customer.statusChangedAt} format="datetime" /> }] : []),
                ...(customer.statusReasonCode ? [{ label: "Status reason", value: customer.statusReasonCode.replaceAll("_", " ").toLowerCase() }] : []),
              ]}
            />
          </Card>
          <Card title="Customer ID history" flush>
            <DataTable<HistoryRow>
              caption="Customer ID history"
              rows={referenceHistory}
              rowKey={(row) => `${row.newReference}-${String(row.changedAt)}`}
              columns={[
                { key: "newReference", header: "Customer ID", primary: true, cell: (row) => <span className="font-mono [overflow-wrap:anywhere]">{row.newReference}</span> },
                { key: "previous", header: "Previous", cell: (row) => (row.previousReference ? <span className="font-mono [overflow-wrap:anywhere]">{row.previousReference}</span> : "—") },
                { key: "changedAt", header: "Changed", cell: (row) => <DateTime value={row.changedAt} format="date" /> },
              ]}
              empty={<p className="p-4 text-sm text-muted">No customer ID changes.</p>}
            />
          </Card>
        </div>
        {isAdmin ? (
          <Card title="Trash">
            <div className="flex min-w-0 flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
              <p id="customer-trash-help" className="text-sm text-body">
                {customer.status === "suspended"
                  ? "Moves the account and all of its orders to the trash. You can restore them until they are deleted permanently."
                  : TRASH_BLOCKED_REASON}
              </p>
              <Button
                variant="danger"
                className="shrink-0"
                disabled={customer.status !== "suspended"}
                aria-describedby="customer-trash-help"
                onClick={() => setTrashOpen(true)}
              >
                {MOVE_TO_TRASH_LABEL}
              </Button>
            </div>
          </Card>
        ) : null}
        {tabs.length > 0 ? (
          <Tabs
            label="Customer sections"
            items={tabs.map((tab) => ({ value: tab.key, label: tab.label, content: <tab.component customerId={customerId} /> }))}
            defaultValue={tabs[0]!.key}
          />
        ) : null}
      </div>
      {isAdmin && customer.status === "suspended" ? (
        <MoveToTrashDialog
          open={trashOpen}
          onOpenChange={setTrashOpen}
          kind="customer"
          publicId={customer.publicId}
          itemLabel={customer.customerRef ?? customer.publicId}
          onMoved={() => navigate("/admin/customers")}
          onRestored={() => navigate(`/admin/customers/${customer.publicId}`)}
        />
      ) : null}
      <StatusDialog
        target={statusTarget}
        onOpenChange={(open) => { if (!open) setStatusTarget(null); }}
        onConfirm={async (status, reasonCode) => {
          await run(() => setStatus.mutateAsync({ customerId, status, reasonCode }), status === "active" ? "Account reactivated" : status === "suspended" ? "Account suspended" : "Account deactivated");
        }}
      />
      <ConfirmDialog
        open={revokeOpen}
        onOpenChange={setRevokeOpen}
        title="Sign out all of this customer's sessions?"
        description="Every device the customer is signed in on will need to sign in again."
        confirmLabel="Sign out sessions"
        destructive
        onConfirm={async () => { await run(() => revokeSessions.mutateAsync({ userId: customerId }), "Sessions signed out"); }}
      />
      {nameOpen ? (
        <NameDialog
          onClose={() => setNameOpen(false)}
          customerId={customerId}
          initial={{ firstName: customer.firstName, lastName: customer.lastName, preferredName: customer.preferredName ?? "" }}
          version={customer.version}
          onChanged={() => void detail.refetch()}
        />
      ) : null}
      <ReferenceDialog
        open={referenceOpen}
        onOpenChange={setReferenceOpen}
        customerId={customerId}
        current={customer.customerRef}
        version={customer.version}
        onChanged={() => void detail.refetch()}
      />
    </>
  );
}

/** Plain-language hint for the "New customer ID" field (Increment 16 standard format). */
export const CUSTOMER_ID_FORMAT_HINT =
  "Standard format: RPCUS, the first 3 letters of the first name and the first 4 of the last name, then 8 random letters or digits, for example RPCUS-JOHSMIT-F8DU0JR2. " +
  "You can also type your own: 3–32 letters, digits or single hyphens. Order numbers already issued do not change. Orders that already exist keep their current folders in SharePoint or OneDrive. Only new orders get folders named with the new ID.";
export const GENERATE_CUSTOMER_ID_LABEL = "Generate from name";
export const GENERATE_CUSTOMER_ID_FAILED = "Couldn't generate a customer ID. Try again, or type one yourself.";

/**
 * Change a customer's ID (step-up, audited server-side). "Generate from name" asks the server for a candidate in the
 * standard format built from the customer's stored name; it reserves and changes nothing, and fills the field so the
 * administrator can still edit it before pressing "Change customer ID". WCAG 2.2: the result is announced through one
 * persistent polite status region (4.1.3); focus stays on the button (aria-disabled while loading, 2.4.3).
 */
export function ReferenceDialog({ open, onOpenChange, customerId, current, version, onChanged }: {
  open: boolean; onOpenChange: (open: boolean) => void; customerId: string; current: string | null; version: number; onChanged: () => void;
}) {
  const trpc = useTRPC();
  const toast = useToast();
  const stepUp = useStepUp();
  const change = useMutation(trpc.identity.admin.customers.changeReference.mutationOptions());
  const suggest = useMutation(trpc.identity.admin.customers.suggestReference.mutationOptions());
  const [reference, setReference] = useState("");
  const [reason, setReason] = useState(REFERENCE_REASONS[0]!.value);
  const [error, setError] = useState<string>();
  const [generated, setGenerated] = useState<{ tone: "ok" | "error"; text: string } | null>(null);
  const requestRef = useRef(0);
  const close = () => { requestRef.current += 1; setReference(""); setError(undefined); setGenerated(null); onOpenChange(false); };
  const onGenerate = async () => {
    if (suggest.isPending) return;
    const request = ++requestRef.current;
    setGenerated(null);
    try {
      const { reference: next } = await stepUp.run(() => suggest.mutateAsync({ customerId }), { reason: "Creating a customer ID needs verification." });
      if (request !== requestRef.current) return;
      setReference(next);
      setError(undefined);
      setGenerated({ tone: "ok", text: `New customer ID filled in: ${next}. Check it, then select Change customer ID.` });
    } catch (err) {
      if (request !== requestRef.current || err instanceof StepUpCancelledError) return;
      setGenerated({ tone: "error", text: GENERATE_CUSTOMER_ID_FAILED });
    }
  };
  const onSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (!reference.trim()) return setError("Enter the new customer ID.");
    try {
      await stepUp.run(() => change.mutateAsync({ customerId, newReference: reference.trim(), expectedVersion: version, reasonCode: reason }), {
        reason: "Changing a customer ID needs verification.",
      });
      toast.show({ tone: "success", title: "Customer ID changed" });
      onChanged();
      close();
    } catch (err) {
      if (err instanceof StepUpCancelledError) return;
      setError(safeError(err)?.fieldErrors?.newReference?.[0] ?? errorMessage(err));
    }
  };
  return (
    <Dialog open={open} onOpenChange={(next) => (next ? onOpenChange(true) : close())} title="Change customer ID"
      description={`Current customer ID: ${current ?? "none"}. The old customer ID is retired permanently and can never be reused.`}>
      <form onSubmit={onSubmit} noValidate className="flex flex-col gap-4">
        <div className="flex min-w-0 flex-col gap-2">
          <Field label="New customer ID" required error={error} hint={CUSTOMER_ID_FORMAT_HINT}>
            <Input value={reference} onChange={(e) => { setReference(e.target.value.toUpperCase()); setGenerated(null); }} autoComplete="off" maxLength={32}
              spellCheck={false} className="font-mono" />
          </Field>
          <div className="flex min-w-0 flex-col items-start gap-1.5">
            <Button type="button" variant="secondary" size="sm" loading={suggest.isPending} onClick={() => void onGenerate()}>
              {GENERATE_CUSTOMER_ID_LABEL}
            </Button>
            <p role="status" aria-live="polite" className={generated?.tone === "error" ? "text-sm font-medium break-words text-danger" : "text-sm break-words text-muted"}>
              {generated?.text ?? ""}
            </p>
          </div>
        </div>
        <Field label="Reason">
          <Select options={REFERENCE_REASONS} value={reason} onChange={(e) => setReason(e.target.value)} />
        </Field>
        <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
          <Button variant="secondary" onClick={close}>Cancel</Button>
          <Button type="submit" loading={change.isPending}>Change customer ID</Button>
        </div>
      </form>
    </Dialog>
  );
}

/** D1: administrator edits a customer's first / last / preferred name (optimistic version; audited without values). */
function NameDialog({ onClose, customerId, initial, version, onChanged }: {
  onClose: () => void; customerId: string; initial: NameValues; version: number; onChanged: () => void;
}) {
  const trpc = useTRPC();
  const toast = useToast();
  const stepUp = useStepUp();
  const update = useMutation(trpc.identity.admin.customers.updateName.mutationOptions());
  const [names, setNames] = useState<NameValues>(initial);
  const [errors, setErrors] = useState<NameErrors>({});
  const [error, setError] = useState<string>();
  const onSubmit = async (event: FormEvent) => {
    event.preventDefault();
    const check = validateNameParts(names, "their");
    setErrors(check.ok ? {} : check.errors);
    if (!check.ok) return;
    try {
      await stepUp.run(() => update.mutateAsync({ customerId, ...check.data, expectedVersion: version }), { reason: "Changing a customer's name needs verification." });
      toast.show({ tone: "success", title: "Name updated" });
      onChanged();
      onClose();
    } catch (err) {
      if (err instanceof StepUpCancelledError) return;
      setError(errorMessage(err));
    }
  };
  return (
    <Dialog open onOpenChange={(next) => { if (!next) onClose(); }} title="Edit customer name"
      description="Invoices and billing documents use the first and last name. Greetings use the preferred name when there is one.">
      <form onSubmit={onSubmit} noValidate className="flex flex-col gap-4">
        {error ? <Callout tone="danger" live="assertive">{error}</Callout> : null}
        <NameFields value={names} onChange={setNames} errors={errors} subject="their" />
        <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
          <Button variant="secondary" onClick={onClose}>Cancel</Button>
          <Button type="submit" loading={update.isPending}>Save name</Button>
        </div>
      </form>
    </Dialog>
  );
}
