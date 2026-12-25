/**
 * Shared visible focus indicator for programmatic (`tabIndex={-1}`) jump/Show targets and error
 * summaries (WCAG 2.4.7, S27-20, N-27dg).
 *
 * Mirrors the global `:focus-visible` ring in `styles/index.css` (`3px solid var(--color-focus)`,
 * `outline-offset: 3px`, `border-radius: 2px`), applied on `:focus` so pointer-triggered Show/jump
 * actions and refused-submit error summaries display the same ring as keyboard-focused controls.
 */
export const PROGRAMMATIC_FOCUS_TARGET_CLASS =
  "rounded-[2px] focus:outline-[3px] focus:outline-solid focus:outline-offset-[3px] focus:outline-[var(--color-focus)]";

/**
 * Shared visible focus indicator for headings focused programmatically during ordinary navigation
 * (e.g. `Wizard` step headings, panel/dialog headings on open, WCAG 2.4.7, LD-27-28, N-27dg).
 *
 * Mirrors the global `:focus-visible` ring in `styles/index.css` (`3px solid var(--color-focus)`,
 * `outline-offset: 3px`, `border-radius: 2px`) on `:focus-visible` only, so keyboard navigation
 * displays the ring while pointer clicks do not draw a box around routine headings.
 */
export const NAVIGATION_FOCUS_HEADING_CLASS =
  "rounded-[2px] focus-visible:outline-[3px] focus-visible:outline-solid focus-visible:outline-offset-[3px] focus-visible:outline-[var(--color-focus)]";
