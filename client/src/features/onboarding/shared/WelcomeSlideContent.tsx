/**
 * Increment 12 (D7, ruling 9): the one renderer for welcome-wizard information slides, shared by the customer
 * runner (`/welcome`) and the builder's Preview so both render identically. Owner: UI foundation maintainer.
 *
 * The body goes through the Policy Centre's `SafePolicyText` (no raw HTML, no images or embedded resources).
 * Slides are stricter than policies: only `https:` links stay links, and slides shown before MFA render every
 * link as its plain label. That rewrite happens here, before the text reaches `SafePolicyText`.
 */
import { CheckCircle2 } from "lucide-react";
import type { Ref } from "react";
import { SafePolicyText } from "@/lib/agreementGate";

/** Same link token as `SafePolicyText` (`[label](href)`, no spaces in the href). */
const LINK_TOKEN = /\[([^\]]+)\]\(([^)\s]+)\)/g;

function isHttpsHref(href: string): boolean {
  try {
    return new URL(href.trim()).protocol === "https:";
  } catch {
    return false;
  }
}

/** Rewrites slide Markdown: every link becomes its label when `linksAsText`, else only non-`https:` links do. */
export function slideBodyForDisplay(body: string, linksAsText: boolean): string {
  return body.replace(LINK_TOKEN, (token, label: string, href: string) => (linksAsText || !isHttpsHref(href) ? label : token));
}

export interface WelcomeSlideContentProps {
  title: string;
  /** Safe Markdown (≤ 8,000 characters, validated by the server). */
  body: string;
  highlights?: readonly string[];
  /** Slides shown before MFA: links render as plain text. */
  linksAsText: boolean;
  /** The runner moves focus here when the slide changes. */
  headingRef?: Ref<HTMLHeadingElement>;
  headingLevel?: 2 | 3;
}

export function WelcomeSlideContent({ title, body, highlights = [], linksAsText, headingRef, headingLevel = 2 }: WelcomeSlideContentProps) {
  const Heading = headingLevel === 3 ? "h3" : "h2";
  const items = highlights.map((item) => item.trim()).filter(Boolean);
  return (
    <div className="flex min-w-0 flex-col gap-4" data-rp-welcome-slide="">
      <Heading ref={headingRef} tabIndex={-1} className="text-xl font-semibold tracking-tight break-words text-ink outline-none">
        {title}
      </Heading>
      {body.trim() ? (
        <div className="min-w-0 text-[0.9375rem] leading-relaxed [overflow-wrap:anywhere]">
          <SafePolicyText bodyText={slideBodyForDisplay(body, linksAsText)} format="safe_markdown" />
        </div>
      ) : null}
      {items.length ? (
        <ul className="flex min-w-0 flex-col gap-2" aria-label="Highlights">
          {items.map((item, index) => (
            <li key={`${index}-${item}`} className="flex min-w-0 items-start gap-2 text-[0.9375rem] text-body">
              <CheckCircle2 aria-hidden="true" className="mt-0.5 size-5 shrink-0 text-success" />
              <span className="min-w-0 break-words">{item}</span>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
