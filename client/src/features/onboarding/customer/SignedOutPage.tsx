/**
 * Increment 12 D3/D7: public `/signed-out`. Fixed text per enumerated `reason`; the query string is never shown
 * or echoed, and this route never loads third-party analytics (the analytics loader allows /privacy and /terms only).
 */
import { Link, useSearch } from "wouter";
import { AuthLayout } from "@/features/auth/components/AuthLayout";
import { buttonClasses } from "@/ui";
import { SIGNED_OUT_COPY, SIGNED_OUT_SIGN_IN, signedOutReasonOf } from "./copy";

export default function SignedOutPage() {
  const copy = SIGNED_OUT_COPY[signedOutReasonOf(useSearch())];
  return (
    <AuthLayout title={copy.title} focusTitle>
      <p className="text-[0.9375rem] break-words text-body" data-rp-signed-out="">
        {copy.body}
      </p>
      <Link href="/sign-in" className={buttonClasses("primary", "md", "mt-6 w-full sm:w-auto")}>
        {SIGNED_OUT_SIGN_IN}
      </Link>
    </AuthLayout>
  );
}
