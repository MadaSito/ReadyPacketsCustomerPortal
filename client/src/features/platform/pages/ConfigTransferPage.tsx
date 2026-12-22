/**
 * Legacy `/admin/settings/transfer` route: redirects to the unified Configuration tab under `/admin/portable?tab=configuration` (Increment 24 E1).
 */
import { Redirect } from "wouter";

export default function ConfigTransferPage() {
  return <Redirect to="/admin/portable?tab=configuration" replace />;
}
