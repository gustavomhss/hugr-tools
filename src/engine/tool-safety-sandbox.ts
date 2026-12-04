export * as ToolSafetySandbox from "./tool-safety-sandbox.js"

// Child Git plumbing receives host executable/OS settings, without provider credentials or Git overrides.
const keys = new Set(["PATH", "SYSTEMROOT", "SYSTEMDRIVE", "PATHEXT", "TMP", "TEMP", "TMPDIR"])

export function environment(): Record<string, string> {
  return Object.fromEntries(Object.entries(process.env).flatMap(([key, value]) =>
    value !== undefined && keys.has(key.toUpperCase()) ? [[key, value] as const] : []))
}
