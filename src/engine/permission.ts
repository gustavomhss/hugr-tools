export * as PermissionV2 from "./permission.js"

import { Context, Effect, Layer } from "effect"
import { FSUtil } from "./fs-util.js"
import type { LocationMutation } from "./location-mutation.js"
import { ToolSafety } from "./tool-safety.js"

export interface ReadAccess {
  readonly path: string
  readonly resource: string
  readonly kind: "read" | "directory"
}

export type AuthorizeRead = (request: ReadAccess) => boolean | Promise<boolean>

export class Service extends Context.Service<Service, {
  readonly assert: (target: LocationMutation.Target, kind: ReadAccess["kind"]) => Effect.Effect<void, ToolSafety.Denied>
}>()("HuGR/Read/Permission") {}

export const layer = (root: string, authorize?: AuthorizeRead) => Layer.succeed(Service, {
  assert: (target, kind) => Effect.gen(function* () {
    if (!FSUtil.contains(root, target.canonical) || ToolSafety.isCredentialPath(target.canonical)
      || ToolSafety.isCredentialPath(target.resource))
      return yield* new ToolSafety.Denied({ reason: "protected-read-path" })
    if (authorize) {
      const allowed = yield* Effect.tryPromise({
        try: async () => authorize({ path: target.canonical, resource: target.resource, kind }),
        catch: () => new ToolSafety.Denied({ reason: "authorization-failed" }),
      })
      if (allowed !== true) return yield* new ToolSafety.Denied({ reason: "read-not-authorized" })
    }
  }),
})
