export * as LocationMutation from "./location-mutation.js"

import path from "node:path"
import { realpath } from "node:fs/promises"
import { Context, Effect, Layer } from "effect"
import { ToolSafety } from "./tool-safety.js"
import { FSUtil } from "./fs-util.js"

export interface Target {
  readonly canonical: string
  readonly resource: string
}

export class Service extends Context.Service<Service, {
  readonly resolve: (requested: string) => Effect.Effect<Target, Error | ToolSafety.Denied>
}>()("HuGR/Read/Location") {}

export const layer = (root: string, configuredRoot: string) => Layer.succeed(Service, {
  resolve: (requested) => Effect.gen(function* () {
    if (!requested || requested.includes("\0") || ToolSafety.isCredentialPath(requested))
      return yield* new ToolSafety.Denied({ reason: "protected-read-path" })
    const resolved = path.resolve(root, requested)
    const lexicalRoot = FSUtil.contains(root, resolved) ? root : configuredRoot
    if (!FSUtil.contains(lexicalRoot, resolved))
      return yield* new ToolSafety.Denied({ reason: "outside-workspace" })
    const canonical = yield* Effect.tryPromise({
      try: () => realpath(resolved),
      catch: (error) => Object.assign(new Error("File or directory could not be resolved."), {
        code: error instanceof Error && "code" in error ? error.code : undefined,
      }),
    })
    if (!FSUtil.contains(root, canonical) || ToolSafety.isCredentialPath(canonical))
      return yield* new ToolSafety.Denied({ reason: "protected-read-path" })
    return { canonical, resource: path.relative(lexicalRoot, resolved).split(path.sep).join("/") || "." }
  }),
})
