export * as ToolSafety from "./tool-safety.js"

import { Schema } from "effect"

export class Denied extends Schema.TaggedErrorClass<Denied>()("ToolSafety.Denied", {
  reason: Schema.String,
}) {
  override get message() {
    const first = `Tool safety HOLD: ${this.reason}`
    if (this.reason === "recognized-secret-output")
      return `${first}\nThe tool ran, but its output contained a credential-shaped value, so the output was discarded.`
    return first
  }
}

const credentialDirectories = new Set([".aws", ".gnupg", ".ssh"])
const credentialFiles = new Set([".git-credentials", ".netrc", ".npmrc", ".pypirc"])

export function isCredentialPath(path: string) {
  const parts = path.toLowerCase().split(/[\\/]/)
  return parts.some((part, index) =>
    credentialDirectories.has(part) || credentialFiles.has(part) || part === ".env" || part.startsWith(".env.") ||
    (part === "credentials" && parts[index - 1] === "git") ||
    (parts[index - 1] === ".cargo" && (part === "credentials" || part === "credentials.toml")))
}
