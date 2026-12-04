export * as ReadReferences from "./read-references.js"

import { randomUUID } from "node:crypto"
import { Clock, Context, Deferred, Effect, Layer, Schema } from "effect"
import { makeLocationNode } from "../effect/app-node.js"
import { ToolOutputStore } from "../tool-output-store.js"
import type { ReadBaselines } from "./read-baselines.js"
import type { ReadSelect } from "./read-select.js"
import { ReadFormatSelect } from "./read-format-select.js"

export const TTL_MILLIS = 15 * 60 * 1_000
export const MAX_REFERENCES = 256
export const MAX_RETAINED_BYTES = 32 * 1024 * 1024
export const MAX_OPERATION_BYTES = 4 * 1024 * 1024
export const MAX_METADATA_BYTES = 8 * 1024 * 1024
export const MAX_RECIPIENTS = 32

export interface Owner {
  readonly sessionID: string
  readonly callID: string
}

export interface Source {
  readonly canonical: string
  readonly resource: string
  readonly kind: "file" | "directory"
  readonly gitCommonDir?: string
}

export type Revision = { readonly kind: "sha256"; readonly digest: string } | { readonly kind: "unverified" }

interface Base {
  readonly source: Source
  readonly revision: Revision
  readonly representation: string
  readonly requested: { readonly offset: number; readonly limit?: number; readonly select?: ReadSelect.Input }
  readonly maximum: { readonly maxLines: number; readonly maxBytes: number }
  /** Inert inspection data. The artifact contains the authoritative retained representation. */
  readonly evidence?: unknown
}

export interface ContinueOperation extends Base {
  readonly kind: "continue"
  readonly revision: Extract<Revision, { kind: "sha256" }>
  readonly offset: number
  readonly limit: number
}

export interface SpanOperation extends Base {
  readonly kind: "span"
  readonly revision: Extract<Revision, { kind: "sha256" }>
  readonly representation: "source-span"
  readonly start: number
  readonly end: number
  readonly position: number
  readonly limit: number
}

export interface OutlineEntry {
  readonly select?: ReadSelect.Input
  readonly name: string
  readonly span: { readonly start: number; readonly end: number }
  readonly line: number
  readonly depth: number
}

export interface OutlineOperation extends Base {
  readonly kind: "outline"
  readonly revision: Extract<Revision, { kind: "sha256" }>
  readonly representation: "outline" | "candidates"
  readonly entries: readonly OutlineEntry[]
  readonly position: number
  readonly limit: number
  readonly notice: string
}

export interface FormatOperation extends Base {
  readonly kind: "format"
  readonly select?: ReadFormatSelect.Input | { readonly outline: true }
  readonly expected?: string
  readonly position: number
  readonly choices?: readonly { readonly name: string; readonly ref: string }[]
  readonly navigation?: string
}

export type SourceOperation = ContinueOperation | SpanOperation | OutlineOperation | FormatOperation

export interface RetainedOperation extends Base {
  readonly kind: "retained"
  readonly artifact: ToolOutputStore.RetainedArtifact
  /** UTF-16 positions in the retained representation, not source line offsets. */
  readonly position: number
  readonly end: number
  readonly next?: SourceOperation
}

export interface BaselineOperation extends Base {
  readonly kind: "baseline"
  readonly revision: Extract<Revision, { kind: "sha256" }>
  readonly artifact: ToolOutputStore.RetainedArtifact
  readonly scope: ReadBaselines.Scope
}

export type Operation = SourceOperation | RetainedOperation | BaselineOperation

export interface Invocation extends Owner {
  closed: boolean
  readonly promptAdmission?: Deferred.Deferred<void>
}

export const invocation = (owner: Owner, phase?: "prompt-admission"): Invocation => ({
  ...owner,
  closed: false,
  ...(phase ? { promptAdmission: Deferred.makeUnsafe<void>() } : {}),
})

export const CurrentInvocation = Context.Reference<Invocation | undefined>("@orchestra/ReadReferences/Invocation", {
  defaultValue: () => undefined,
})

export class ReferenceError extends Schema.TaggedErrorClass<ReferenceError>()("ReadTool.ReferenceError", {
  reason: Schema.Literals(["malformed", "unavailable", "expired", "inactive", "capacity", "artifact", "invalid-operation"]),
}) {
  override get message() {
    switch (this.reason) {
      case "malformed": return "Malformed read reference. Copy a supplied read({ref}) call or restart with a path read."
      case "unavailable": return "Read reference is unavailable in this session. Restart with a path read."
      case "expired": return "Read reference expired. Restart with a path read."
      case "inactive": return "Read reference requires an active canonical invocation."
      case "capacity": return "Read reference retention limit reached. Restart with a smaller path read."
      case "artifact": return "Retained read content is unavailable or changed. Restart with a path read."
      case "invalid-operation": return "Read reference operation is invalid or unverifiable. Restart with a path read."
    }
  }
}

export interface Resolved {
  readonly ref: string
  /** Content ownership can remain external through recipient-owned replay continuations. */
  readonly shared?: true
  readonly operation: Operation
  readonly expiresAt: number
}

export interface Interface {
  readonly retain: (owner: Owner, text: string) => Effect.Effect<ToolOutputStore.RetainedArtifact, ReferenceError>
  readonly prepare: (owner: Owner, operation: Operation) => Effect.Effect<string, ReferenceError>
  /** Stage a host-only handoff for this invocation. ReadSharing validates the Session relationship first. */
  readonly share: (ref: string, fromSessionID: string, toSessionID: string) => Effect.Effect<void, ReferenceError>
  /** Metadata only. Reauthorize the original source before loading content or executing the operation. */
  readonly resolve: (ref: string, sessionID: string) => Effect.Effect<Resolved, ReferenceError>
  readonly resolveBaseline: (id: string, sessionID: string) => Effect.Effect<Resolved & { operation: BaselineOperation }, ReferenceError>
  /** Called after source authorization; validates the immutable artifact during bounded acquisition. */
  readonly load: (artifact: ToolOutputStore.RetainedArtifact) => Effect.Effect<string, ReferenceError>
  readonly finish: (current: Invocation, succeeded: boolean) => Effect.Effect<void>
  readonly cleanup: () => Effect.Effect<void>
}

export class Service extends Context.Service<Service, Interface>()("@orchestra/v2/ReadReferences") {}

type Evidence = { readonly value: unknown; readonly bytes: number }
type Entry = {
  readonly ref: string
  readonly owner: Owner
  readonly recipients: Set<string>
  readonly grants: Set<Grant>
  readonly operation: Operation
  readonly bytes: number
  readonly evidence?: Evidence
  readonly artifact?: string
  readonly pins: Set<Invocation>
  active: boolean
  expiresAt: number
}
type Artifact = {
  readonly key: string
  readonly sessionID: string
  readonly bytes: number
  readonly pins: Set<Invocation>
  handle?: ToolOutputStore.RetainedArtifact
  binding?: string
  pending: boolean
  deleting: boolean
}
type Pending = {
  readonly candidates: Set<string>
  readonly references: Set<string>
  readonly artifacts: Set<string>
  readonly grants: Set<Grant>
}
type Grant = { readonly entry: Entry; readonly recipient: string; readonly invocation: Invocation }

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const store = yield* ToolOutputStore.Service
    const references = new Map<string, Entry>()
    const artifacts = new Map<string, Artifact>()
    const paths = new Map<string, string>()
    const invocations = new Map<Invocation, Pending>()
    const evidenceCache = new WeakMap<object, Evidence>()

    const pending = (current: Invocation) => {
      const known = invocations.get(current)
      if (known) return known
      const value: Pending = { candidates: new Set(), references: new Set(), artifacts: new Set(), grants: new Set() }
      invocations.set(current, value)
      return value
    }
    const requireInvocation = Effect.fnUntraced(function* (owner?: Owner) {
      const current = yield* CurrentInvocation
      if (!current || current.closed ||
        (owner && (current.sessionID !== owner.sessionID || current.callID !== owner.callID)))
        return yield* new ReferenceError({ reason: "inactive" })
      return current
    })
    const pinArtifact = (current: Invocation, artifact: Artifact) => {
      artifact.pins.add(current)
      pending(current).artifacts.add(artifact.key)
    }
    const forget = (ref: string) => { references.delete(ref) }
    const accessible = (entry: Entry, sessionID: string) =>
      entry.owner.sessionID === sessionID || entry.recipients.has(sessionID)
    const canUseArtifact = (current: Invocation, artifact: Artifact) =>
      artifact.sessionID === current.sessionID || Array.from(invocations.get(current)?.references ?? []).some((ref) => {
        const entry = references.get(ref)
        return entry?.active && accessible(entry, current.sessionID) && entry.artifact === artifact.key
      })
    const retainedUsage = () => Array.from(artifacts.values()).reduce((bytes, artifact) => bytes + artifact.bytes, 0)
    const metadataUsage = () => {
      const evidence = new Set<Evidence>()
      const bytes = Array.from(references.values()).reduce((bytes, entry) => {
        if (entry.evidence) evidence.add(entry.evidence)
        return bytes + entry.bytes + Array.from(entry.recipients).reduce((size, id) => size + Buffer.byteLength(id, "utf8"), 0) +
          Array.from(entry.grants).reduce((size, grant) => size + Buffer.byteLength(grant.recipient, "utf8"), 0)
      }, 0)
      return bytes + Array.from(evidence).reduce((bytes, item) => bytes + item.bytes, 0)
    }
    const evict = () => {
      const oldest = Array.from(references.values()).find((entry) => entry.active && entry.pins.size === 0 && entry.grants.size === 0)
      if (!oldest) return false
      forget(oldest.ref)
      return true
    }
    const collect = Effect.fnUntraced(function* () {
      const unused = Array.from(artifacts.values()).filter((artifact) =>
        !artifact.pending && !artifact.deleting && artifact.pins.size === 0 &&
        !Array.from(references.values()).some((entry) => entry.artifact === artifact.key))
      for (const artifact of unused) {
        // Claim removal synchronously: another invocation cannot pin or prepare this handle while deletion awaits I/O.
        if (artifacts.get(artifact.key) !== artifact || artifact.deleting || artifact.pins.size ||
          Array.from(references.values()).some((entry) => entry.artifact === artifact.key)) continue
        artifact.deleting = true
        const removed = artifact.handle
          ? yield* store.remove(artifact.handle).pipe(
              Effect.map(() => true), Effect.catch(() => Effect.succeed(false)),
              Effect.onExit((exit) => exit._tag === "Failure"
                ? Effect.sync(() => { artifact.deleting = false }) : Effect.void),
            )
          : true
        if (removed) {
          artifacts.delete(artifact.key)
          if (artifact.handle) paths.delete(artifact.handle.path)
        } else artifact.deleting = false
        // Failed deletion stays charged and is retried on the next cleanup; it cannot finance more retention.
      }
    })
    const cleanup = Effect.fn("ReadReferences.cleanup")(function* () {
      const now = yield* Clock.currentTimeMillis
      for (const entry of references.values())
        if (entry.active && entry.expiresAt <= now && entry.pins.size === 0 && entry.grants.size === 0) forget(entry.ref)
      yield* collect()
    })
    const artifactOf = (handle: ToolOutputStore.RetainedArtifact) => {
      const key = paths.get(handle.path)
      const artifact = key === undefined ? undefined : artifacts.get(key)
      return artifact && !artifact.pending && !artifact.deleting && artifact.handle?.digest === handle.digest &&
        artifact.handle.bytes === handle.bytes && artifact.handle.length === handle.length ? artifact : undefined
    }

    const retain = Effect.fn("ReadReferences.retain")(function* (owner: Owner, text: string) {
      const current = yield* requireInvocation(owner)
      const bytes = Buffer.byteLength(text, "utf8")
      if (bytes > ToolOutputStore.MAX_RETAINED_BYTES) return yield* new ReferenceError({ reason: "capacity" })
      yield* cleanup()
      while (retainedUsage() + bytes > MAX_RETAINED_BYTES || artifacts.size >= MAX_REFERENCES) {
        if (!evict()) return yield* new ReferenceError({ reason: "capacity" })
        yield* collect()
      }
      if (current.closed) return yield* new ReferenceError({ reason: "inactive" })
      const artifact: Artifact = {
        key: randomUUID(), sessionID: owner.sessionID, bytes, pins: new Set(), pending: true, deleting: false,
      }
      // Reserve before the write can suspend; concurrent candidates count against the same cap.
      artifacts.set(artifact.key, artifact)
      pinArtifact(current, artifact)
      const retention: ToolOutputStore.Retention = {}
      return yield* Effect.gen(function* () {
        const handle = yield* store.retain(text, retention).pipe(Effect.mapError(() => new ReferenceError({ reason: "artifact" })))
        artifact.handle = handle
        artifact.pending = false
        paths.set(handle.path, artifact.key)
        if (current.closed) return yield* new ReferenceError({ reason: "inactive" })
        return handle
      }).pipe(Effect.onExit((exit) => {
        if (exit._tag === "Success") return Effect.void
        // A partial write or an interrupted successful handoff still owns its charged reservation.
        artifact.handle ??= retention.artifact
        if (artifact.handle) paths.set(artifact.handle.path, artifact.key)
        artifact.pending = false
        artifact.pins.delete(current)
        invocations.get(current)?.artifacts.delete(artifact.key)
        return collect()
      }))
    })

    const copyEvidence = (value: unknown) => {
      if (value === undefined) return undefined
      const cached = typeof value === "object" && value !== null ? evidenceCache.get(value) : undefined
      if (cached) return cached
      const copied = snapshot(value)
      const evidence: Evidence = { value: copied, bytes: Buffer.byteLength(JSON.stringify(copied), "utf8") }
      if (typeof copied === "object" && copied !== null) evidenceCache.set(copied, evidence)
      return evidence
    }
    const prepare = Effect.fn("ReadReferences.prepare")(function* (owner: Owner, operation: Operation) {
      const current = yield* requireInvocation(owner)
      const copied = yield* Effect.try({
        try: () => {
          validate(operation)
          const evidence = copyEvidence(operation.evidence)
          const base = snapshot({ ...operation, evidence: undefined }) as Operation
          const value = Object.freeze({ ...base, ...(evidence ? { evidence: evidence.value } : {}) }) as Operation
          const bytes = Buffer.byteLength(JSON.stringify(base), "utf8")
          if (bytes + (evidence?.bytes ?? 0) > MAX_OPERATION_BYTES) throw new Error("Read metadata exceeds its limit")
          return { operation: value, bytes, evidence }
        },
        catch: () => new ReferenceError({ reason: "invalid-operation" }),
      })
      yield* cleanup()
      const artifact = copied.operation.kind === "retained" || copied.operation.kind === "baseline" ? artifactOf(copied.operation.artifact) : undefined
      if ((copied.operation.kind === "retained" || copied.operation.kind === "baseline") && (!artifact || !canUseArtifact(current, artifact)))
        return yield* new ReferenceError({ reason: "artifact" })
      if (artifact) {
        const binding = identity(copied.operation)
        if (artifact.binding !== undefined && artifact.binding !== binding)
          return yield* new ReferenceError({ reason: "invalid-operation" })
        artifact.binding = binding
        pinArtifact(current, artifact)
      }
      const extra = () => copied.bytes + (copied.evidence &&
        !Array.from(references.values()).some((entry) => entry.evidence === copied.evidence) ? copied.evidence.bytes : 0)
      while (references.size >= MAX_REFERENCES || metadataUsage() + extra() > MAX_METADATA_BYTES) {
        if (!evict()) return yield* new ReferenceError({ reason: "capacity" })
        yield* collect()
      }
      if (current.closed) return yield* new ReferenceError({ reason: "inactive" })
      const ref = (operation.kind === "baseline" ? "readbase_" : "readref_") + randomUUID().replaceAll("-", "")
      references.set(ref, {
        ref, owner: Object.freeze({ ...owner }), recipients: new Set(), grants: new Set(), operation: copied.operation, bytes: copied.bytes,
        evidence: copied.evidence, artifact: artifact?.key, pins: new Set(), active: false, expiresAt: 0,
      })
      pending(current).candidates.add(ref)
      return ref
    })

    const resolveEntry = Effect.fn("ReadReferences.resolveEntry")(function* (ref: string, sessionID: string, baseline: boolean) {
      if (!(baseline ? /^readbase_[a-f0-9]{32}$/ : /^readref_[a-f0-9]{32}$/).test(ref)) return yield* new ReferenceError({ reason: "malformed" })
      const entry = references.get(ref)
      const current = yield* CurrentInvocation
      if (!entry?.active || (current && (current.closed || current.sessionID !== sessionID)))
        return yield* new ReferenceError({ reason: "unavailable" })
      while (!accessible(entry, sessionID)) {
        const admissions = Array.from(entry.grants).flatMap((grant) =>
          grant.recipient === sessionID && grant.invocation.promptAdmission ? [grant.invocation.promptAdmission] : [])
        if (admissions.length === 0) return yield* new ReferenceError({ reason: "unavailable" })
        const remaining = entry.expiresAt - (yield* Clock.currentTimeMillis)
        if (remaining <= 0) return yield* new ReferenceError({ reason: "unavailable" })
        // An active child can see the committed inbox row before Task acknowledges admission.
        yield* Effect.raceAll(admissions.map(Deferred.await)).pipe(
          Effect.timeoutOrElse({ duration: remaining, orElse: () => new ReferenceError({ reason: "unavailable" }) }),
        )
      }
      const now = yield* Clock.currentTimeMillis
      if (current?.closed || references.get(ref) !== entry)
        return yield* new ReferenceError({ reason: "unavailable" })
      if (entry.expiresAt <= now) return yield* new ReferenceError({ reason: "expired" })
      if (current) {
        entry.pins.add(current)
        pending(current).references.add(ref)
        if (entry.artifact) {
          const artifact = artifacts.get(entry.artifact)
          if (!artifact || artifact.deleting) return yield* new ReferenceError({ reason: "artifact" })
          pinArtifact(current, artifact)
        }
      }
      const contentOwner = entry.artifact ? artifacts.get(entry.artifact)?.sessionID : entry.owner.sessionID
      return Object.freeze({
        ref, operation: entry.operation, expiresAt: entry.expiresAt,
        ...(contentOwner !== sessionID ? { shared: true as const } : {}),
      })
    })

    const share = Effect.fn("ReadReferences.share")(function* (ref: string, fromSessionID: string, toSessionID: string) {
      const current = yield* requireInvocation()
      if ((current.sessionID !== fromSessionID && current.sessionID !== toSessionID) ||
        !fromSessionID || !toSessionID || toSessionID.length > 256 ||
        !/^(?:readref|readbase)_[a-f0-9]{32}$/.test(ref))
        return yield* new ReferenceError({ reason: "unavailable" })
      const now = yield* Clock.currentTimeMillis
      if (current.closed) return yield* new ReferenceError({ reason: "inactive" })
      const entry = references.get(ref)
      if (!entry?.active || !accessible(entry, fromSessionID))
        return yield* new ReferenceError({ reason: "unavailable" })
      if (entry.expiresAt <= now) return yield* new ReferenceError({ reason: "expired" })
      if (accessible(entry, toSessionID)) return
      if (Array.from(entry.grants).some((grant) => grant.recipient === toSessionID && grant.invocation === current)) return
      if (entry.recipients.size + entry.grants.size >= MAX_RECIPIENTS ||
        metadataUsage() + Buffer.byteLength(toSessionID, "utf8") > MAX_METADATA_BYTES)
        return yield* new ReferenceError({ reason: "capacity" })
      const grant = { entry, recipient: toSessionID, invocation: current }
      entry.grants.add(grant)
      pending(current).grants.add(grant)
    })

    const resolve = (ref: string, sessionID: string) => resolveEntry(ref, sessionID, false)
    const resolveBaseline = Effect.fn("ReadReferences.resolveBaseline")(function* (id: string, sessionID: string) {
      const resolved = yield* resolveEntry(id, sessionID, true)
      if (resolved.operation.kind !== "baseline") return yield* new ReferenceError({ reason: "invalid-operation" })
      return { ...resolved, operation: resolved.operation }
    })

    const load = Effect.fn("ReadReferences.load")(function* (handle: ToolOutputStore.RetainedArtifact) {
      const current = yield* requireInvocation()
      const artifact = artifactOf(handle)
      if (!artifact || !canUseArtifact(current, artifact))
        return yield* new ReferenceError({ reason: "artifact" })
      pinArtifact(current, artifact)
      return yield* store.load(handle).pipe(Effect.mapError(() => new ReferenceError({ reason: "artifact" })))
    })

    const finish = (current: Invocation, succeeded: boolean) => Effect.uninterruptible(Effect.gen(function* () {
      if (current.closed) return
      const now = yield* Clock.currentTimeMillis
      // This is the final commit point. No filesystem work or asynchronous callback may follow activation.
      yield* Effect.sync(() => {
        if (current.closed) return
        current.closed = true
        const state = invocations.get(current)
        for (const ref of state?.candidates ?? []) {
          const entry = references.get(ref)
          if (!entry) continue
          if (!succeeded) {
            forget(ref)
            continue
          }
          entry.active = true
          entry.expiresAt = now + TTL_MILLIS
        }
        for (const grant of state?.grants ?? []) {
          grant.entry.grants.delete(grant)
          if (succeeded && grant.entry.expiresAt > now) grant.entry.recipients.add(grant.recipient)
        }
        for (const ref of state?.references ?? []) references.get(ref)?.pins.delete(current)
        for (const key of state?.artifacts ?? []) artifacts.get(key)?.pins.delete(current)
        invocations.delete(current)
        if (current.promptAdmission) Deferred.doneUnsafe(current.promptAdmission, Effect.void)
        // Unreferenced content remains charged until cleanup or the next admission proves removal succeeded.
      })
    }))

    return Service.of({ retain, prepare, share, resolve, resolveBaseline, load, finish, cleanup })
  }),
)

function snapshot(value: unknown): unknown {
  const seen = new Set<object>()
  const visit = (value: unknown, depth: number): unknown => {
    if (value === undefined || value === null || typeof value === "string" || typeof value === "boolean") return value
    if (typeof value === "number" && Number.isFinite(value)) return value
    if (typeof value !== "object" || value === null || depth > 64 || seen.has(value))
      throw new Error("Read metadata must be finite, acyclic data")
    if (!Array.isArray(value) && Object.getPrototypeOf(value) !== Object.prototype &&
      Object.getPrototypeOf(value) !== null) throw new Error("Read metadata must be plain data")
    seen.add(value)
    const copied = Array.isArray(value)
      ? value.map((item) => visit(item, depth + 1))
      : Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)
          .map(([key, item]) => [key, visit(item, depth + 1)]))
    seen.delete(value)
    return Object.freeze(copied)
  }
  return visit(value, 0)
}

function validate(operation: Operation) {
  const positive = (value: number) => Number.isSafeInteger(value) && value > 0
  if (!operation.source.canonical || !operation.source.resource ||
    !["file", "directory"].includes(operation.source.kind) || !operation.representation ||
    !positive(operation.requested.offset) ||
    (operation.requested.limit !== undefined && !positive(operation.requested.limit)) ||
    !positive(operation.maximum.maxLines) || !positive(operation.maximum.maxBytes) ||
    (operation.revision.kind !== "unverified" &&
      (operation.revision.kind !== "sha256" || !/^[a-f0-9]{64}$/.test(operation.revision.digest))))
    throw new Error("Invalid read operation metadata")
  if (operation.kind === "baseline") {
    const scope = operation.scope
    if (operation.source.kind !== "file" || operation.revision.kind !== "sha256" ||
      !["utf8", "text-lines", "line-chunks", "source-span"].includes(operation.representation) ||
      !["file", "lines", "selection"].includes(scope.kind) ||
      (scope.kind === "lines" && (!positive(scope.offset) || !Number.isSafeInteger(scope.count) || scope.count < 0 ||
        scope.count > 100_000 || !["lf", "literal"].includes(scope.normalization))) ||
      (scope.kind === "selection" && (!Number.isSafeInteger(scope.start) || !Number.isSafeInteger(scope.end) ||
        scope.start < 0 || scope.start > scope.end || Object.keys(scope.select).length !== 1 ||
        !Object.entries(scope.select).every(([key, value]) =>
          ["symbol", "heading", "pointer"].includes(key) && typeof value === "string"))))
      throw new Error("Invalid retained comparison scope")
    return
  }
  if (operation.kind === "format") {
    if (!Number.isSafeInteger(operation.position) || operation.position < 0 ||
      operation.position > 4 * 1024 * 1024 + 32 * 1024 ||
      !["csv-rows", "sheet-cells", "pdf-text", "log-lines", "git-blob", "git-tree", "format-outline"].includes(operation.representation) ||
      (operation.navigation !== undefined && Buffer.byteLength(operation.navigation, "utf8") > 32 * 1024) ||
      (operation.choices !== undefined && (operation.choices.length > 20 ||
        operation.choices.some((choice) => typeof choice.name !== "string" || !/^readref_[a-f0-9]{32}$/.test(choice.ref)))))
      throw new Error("Invalid format continuation")
    if (operation.select !== undefined)
      Schema.decodeUnknownSync(Schema.Union([ReadFormatSelect.Input, Schema.Struct({ outline: Schema.Literal(true) })]),
        { onExcessProperty: "error" })(operation.select)
    if (operation.revision.kind === "sha256") {
      if (operation.expected !== operation.revision.digest) throw new Error("Format continuation must verify its capture")
    } else if (!operation.select || !("git" in operation.select) ||
      !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(operation.select.git.revision) ||
      operation.position !== 0 || operation.expected !== undefined)
      throw new Error("An unacquired format target must name an immutable Git commit")
    return
  }
  if (operation.kind === "continue") {
    if (operation.revision.kind !== "sha256" || !positive(operation.offset) || !positive(operation.limit))
      throw new Error("A continuation needs a verifiable revision and a positive range")
    return
  }
  if (operation.kind === "span") {
    if (operation.revision.kind !== "sha256" || operation.source.kind !== "file" ||
      operation.representation !== "source-span" || !positive(operation.limit) ||
      ![operation.start, operation.end, operation.position].every((value) => Number.isSafeInteger(value) && value >= 0) ||
      operation.start > operation.position || operation.position > operation.end)
      throw new Error("Invalid selected source range")
    return
  }
  if (operation.kind === "outline") {
    if (operation.revision.kind !== "sha256" || operation.source.kind !== "file" ||
      !["outline", "candidates"].includes(operation.representation) || !positive(operation.limit) ||
      !Number.isSafeInteger(operation.position) || operation.position < 0 || operation.position > operation.entries.length ||
      operation.entries.length > 4_096 || typeof operation.notice !== "string" ||
      operation.entries.some((entry) => typeof entry.name !== "string" || !positive(entry.line) ||
        !Number.isSafeInteger(entry.depth) || entry.depth < 0 ||
        ![entry.span.start, entry.span.end].every((value) => Number.isSafeInteger(value) && value >= 0) ||
        entry.span.start > entry.span.end))
      throw new Error("Invalid structural outline")
    return
  }
  if (operation.kind !== "retained" || !Number.isSafeInteger(operation.position) ||
    !Number.isSafeInteger(operation.end) || operation.position < 0 || operation.position > operation.end ||
    operation.end > operation.artifact.length) throw new Error("Invalid retained representation range")
  if (operation.next) {
    validate(operation.next)
    if (!["continue", "span", "outline", "format"].includes(operation.next.kind) ||
      identity(operation.next) !== identity(operation))
      throw new Error("Continuation cannot switch source, revision or representation")
  }
}

function identity(operation: Operation) {
  return JSON.stringify([
    operation.source.canonical, operation.source.resource, operation.source.kind, operation.source.gitCommonDir,
    operation.revision.kind, operation.revision.kind === "sha256" ? operation.revision.digest : "",
    operation.representation, operation.kind === "baseline" ? operation.scope : undefined,
  ])
}

export const node = makeLocationNode({ service: Service, layer, deps: [ToolOutputStore.node] })
