export * as ToolOutputStore from "./tool-output-store.js"

import { createHash, randomUUID } from "node:crypto"
import { Context, Effect, Layer } from "effect"
import { makeLocationNode } from "./effect/app-node.js"

export const MAX_RETAINED_BYTES = 16 * 1024 * 1024

export interface RetainedArtifact {
  readonly path: string
  readonly digest: string
  readonly bytes: number
  readonly length: number
}

export interface Retention {
  artifact?: RetainedArtifact
}

interface Interface {
  readonly limits: () => Effect.Effect<{ maxLines: number; maxBytes: number }>
  readonly retain: (text: string, retention: Retention) => Effect.Effect<RetainedArtifact, Error>
  readonly load: (handle: RetainedArtifact) => Effect.Effect<string, Error>
  readonly remove: (handle: RetainedArtifact) => Effect.Effect<void, Error>
}

export class Service extends Context.Service<Service, Interface>()("HuGR/Read/OutputStore") {}

const layer = Layer.effect(Service, Effect.sync(() => {
  const artifacts = new Map<RetainedArtifact, string>()
  return Service.of({
    limits: () => Effect.succeed({ maxLines: 2_000, maxBytes: 50 * 1024 }),
    retain: (value, retention) => Effect.suspend(() => {
      const bytes = Buffer.byteLength(value)
      if (bytes > MAX_RETAINED_BYTES) return Effect.fail(new Error("Read artifact is too large."))
      const artifact = Object.freeze({
        path: "memory:" + randomUUID(),
        digest: createHash("sha256").update(value).digest("hex"),
        bytes,
        length: value.length,
      })
      artifacts.set(artifact, value)
      retention.artifact = artifact
      return Effect.succeed(artifact)
    }),
    load: (handle) => Effect.suspend(() => {
      const text = artifacts.get(handle)
      return text === undefined ? Effect.fail(new Error("Read artifact expired.")) : Effect.succeed(text)
    }),
    remove: (handle) => Effect.sync(() => { artifacts.delete(handle) }),
  })
}))

export const node = makeLocationNode({ service: Service, layer, deps: [] })
