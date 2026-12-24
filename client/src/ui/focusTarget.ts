/**
 * Shared visible focus indicator for programmatic (`tabIndex={-1}`) jump/Show targets
 * (WCAG 2.4.7, S27-20).
 *
 * Uses `:focus` (not only `:focus-visible`) because these elements only receive focus from
 * programmatic Show/jump actions, including pointer clicks on Show. `focus:outline-solid`
 * overrides the global `:focus { outline: none }` reset in `styles/index.css`; `--color-action`
 * exceeds 3:1 contrast against adjacent surfaces in both light and dark themes.
 */
export const PROGRAMMATIC_FOCUS_TARGET_CLASS =
  "rounded-[var(--radius-control)] focus:outline-2 focus:outline-solid focus:outline-offset-2 focus:outline-action";
