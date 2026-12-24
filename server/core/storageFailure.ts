/**
 * N-P20 / LD-P2c: a log-safe descriptor of why an object-storage read failed. Returns the Node error code
 * (for example `ENOENT`, `EACCES`, `EIO`) or the error class name, and never the message: storage messages carry the
 * object path, and storage keys must not reach the logs.
 */
export function storageFailureCode(error: unknown): string {
  if (error && typeof error === "object") {
    const code = (error as { code?: unknown }).code;
    if (typeof code === "string" && /^[A-Z][A-Z0-9_]{0,39}$/u.test(code)) return code;
    const name = (error as { name?: unknown }).name;
    if (typeof name === "string" && /^[A-Za-z][A-Za-z0-9_]{0,39}$/u.test(name)) return name;
  }
  return "UNKNOWN";
}
