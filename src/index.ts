import { randomUUID } from "node:crypto"
import { realpath } from "node:fs/promises"
import path from "node:path"
import { Effect, Exit, Layer, ManagedRuntime, Schema } from "effect"
import { FSUtil } from "./engine/fs-util.js"
import { GitCli } from "./engine/git-cli.js"
import { Image } from "./engine/image.js"
import { LocationMutation } from "./engine/location-mutation.js"
import { OutputInspector } from "./engine/output-inspector.js"
import { PermissionV2 } from "./engine/permission.js"
import type { AuthorizeRead } from "./engine/permission.js"
import type { ToolOutput } from "./engine/result.js"
import { ToolOutputStore } from "./engine/tool-output-store.js"
import { ReadEvidence } from "./engine/tool/read-evidence.js"
import { ReadToolFileSystem } from "./engine/tool/read-filesystem.js"
import { ReadFormats } from "./engine/tool/read-formats.js"
import { ReadReferences } from "./engine/tool/read-references.js"
import { ReadSymbols } from "./engine/tool/read-symbols.js"
import { ToolTextProjection } from "./engine/tool/text-projection.js"
import { definition, Input } from "./engine/tool/read.js"

export { description as readDescription } from "./engine/tool/read.js"
export type { ReadAccess, AuthorizeRead } from "./engine/permission.js"

export type ReadInput = typeof Input.Type
export type ReadEvidenceReceipt = NonNullable<ReturnType<typeof ReadEvidence.receipt>>
export type ReadContent =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string }
export interface ReadResult {
  readonly content: ReadContent[]
  readonly evidence?: ReadEvidenceReceipt
}

function runtimeFor(root: string, configuredRoot: string, authorize?: AuthorizeRead) {
  const dependencies = Layer.mergeAll(FSUtil.node.layer, GitCli.node.layer, ToolOutputStore.node.layer)
  const tools = Layer.mergeAll(ReadToolFileSystem.node.layer, ReadFormats.node.layer, ReadReferences.node.layer,
    ReadSymbols.node.layer, Image.node.layer, LocationMutation.layer(root, configuredRoot), PermissionV2.layer(root, authorize))
  return ManagedRuntime.make(tools.pipe(Layer.provideMerge(dependencies)))
}

/** One workspace and one session of references. Construct a new reader when the host opens a session. */
export function createRead(options: { readonly root: string; readonly authorize?: AuthorizeRead }) {
  const sessionID = randomUUID()
  const configuredRoot = path.resolve(options.root)
  let runtime: Promise<ReturnType<typeof runtimeFor>> | undefined
  let closed = false

  return {
    async read(input: unknown, call?: { readonly signal?: AbortSignal }): Promise<ReadResult> {
      if (closed) throw new Error("Read session is closed.")
      call?.signal?.throwIfAborted()
      const args = Schema.decodeUnknownSync(Input)(input, { onExcessProperty: "error" })
      const active = await (runtime ??= realpath(configuredRoot).then((root) => runtimeFor(root, configuredRoot, options.authorize)))
      if (closed) throw new Error("Read session is closed.")
      const owner = { sessionID, callID: randomUUID() }
      const invocation = ReadReferences.invocation(owner)
      const observation: ReadEvidence.Observation = { ...owner, closed: false }
      const work = Effect.gen(function* () {
        const read = yield* definition
        const references = yield* ReadReferences.Service
        const resources = yield* ToolOutputStore.Service

        return yield* Effect.gen(function* () {
          const result = yield* read.execute(args, { sessionID, toolCallID: owner.callID })
          const projected = read.project(result)
          const cap = yield* resources.limits()
          const inspector = OutputInspector.make()
          const reason = inspector.push(projected.text) ?? inspector.finish()
          if (reason) return yield* Effect.fail(new Error("Read output contained a credential-shaped value."))

          const text = projected.text
          const candidate = observation.candidate
          let output: ToolOutput = { content: projected.parts }
          if (Buffer.byteLength(text) > cap.maxBytes || text.split("\n").length > cap.maxLines) {
            if (!candidate) return yield* Effect.fail(new Error("Read output exceeds the configured budget."))
            const { acquisition } = candidate
            const artifact = yield* references.retain(owner, acquisition.content)
            const ref = yield* references.prepare(owner, {
              kind: "retained",
              source: acquisition.source,
              revision: acquisition.revision,
              representation: acquisition.representation,
              requested: acquisition.requested,
              maximum: candidate.maximum,
              artifact,
              position: candidate.view.start,
              end: acquisition.content.length,
              ...(candidate.nextOperation ? { next: candidate.nextOperation } : {}),
              evidence: ReadEvidence.snapshot(acquisition),
            })
            candidate.replay = ref
            const notice = "Output truncated. Recover retained content: read(" + JSON.stringify({ ref }) + ")."
            output = { content: [{ type: "text", text: notice }] }
            ToolTextProjection.record(output, text, ToolTextProjection.literal(notice))
          }

          const evidence = ReadEvidence.receipt(observation, output)
          const content = output.content.map((part): ReadContent => part.type === "text"
            ? { type: "text", text: part.text }
            : { type: "image", data: part.data, mimeType: part.mime })
          return { content, ...(evidence ? { evidence } : {}) }
        }).pipe(Effect.onExit((exit) => Effect.uninterruptible(Effect.gen(function* () {
          yield* references.finish(invocation, Exit.isSuccess(exit))
          observation.closed = true
          observation.candidate = undefined
        }))))
      }).pipe(
        Effect.provideService(ReadReferences.CurrentInvocation, invocation),
        Effect.provideService(ReadEvidence.Current, observation),
      )
      return active.runPromise(work, call?.signal ? { signal: call.signal } : undefined)
    },
    async dispose(): Promise<void> {
      closed = true
      if (runtime) await (await runtime).dispose()
    },
  }
}
