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
  const artifacts = new Map<string, { handle: RetainedArtifact; text: string }>()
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
      artifacts.set(artifact.path, { handle: artifact, text: value })
      retention.artifact = artifact
      return Effect.succeed(artifact)
    }),
    load: (handle) => Effect.suspend(() => {
      const artifact = artifacts.get(handle.path)
      if (!artifact || artifact.handle.digest !== handle.digest || artifact.handle.bytes !== handle.bytes ||
        artifact.handle.length !== handle.length)
        return Effect.fail(new Error("Read artifact is unavailable."))
      return Effect.succeed(artifact.text)
    }),
    remove: (handle) => Effect.sync(() => { artifacts.delete(handle.path) }),
  })
}))

export const node = makeLocationNode({ service: Service, layer, deps: [] })
