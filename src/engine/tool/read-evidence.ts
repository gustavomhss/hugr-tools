export * as ReadEvidence from "./read-evidence.js"

import type { ToolOutput } from "../result.js"
import { Context, Effect, Schema } from "effect"
import type { ReadReferences } from "./read-references.js"
import { ToolTextProjection } from "./text-projection.js"
import { ReadSelect } from "./read-select.js"
import { ReadBaselines } from "./read-baselines.js"
import { ReadChanges } from "./read-changes.js"

const Range = Schema.Struct({ start: Schema.Number, end: Schema.Number })
const Source = Schema.Struct({
  canonical: Schema.String,
  resource: Schema.String,
  kind: Schema.Literals(["file", "directory"]),
  gitCommonDir: Schema.String.pipe(Schema.optional),
})
const Revision = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("sha256"), digest: Schema.String }),
  Schema.Struct({ kind: Schema.Literal("unverified") }),
])

/** Source byte ranges and rendered UTF-16 ranges are deliberately different coordinate spaces. */
export const Snapshot = Schema.Struct({
  source: Source,
  revision: Revision,
  representation: Schema.Literals(["utf8", "text-lines", "line-chunks", "directory-entries", "source-span", "outline", "candidates", "changes", "csv-rows", "sheet-cells", "pdf-text", "log-lines", "git-blob", "git-tree", "format-outline"]),
  requested: Schema.Struct({
    offset: Schema.Number,
    limit: Schema.Number.pipe(Schema.optional),
    select: ReadSelect.Input.pipe(Schema.optional),
  }),
  scope: ReadSelect.Scope.pipe(Schema.optional),
  baseline: ReadBaselines.Receipt.pipe(Schema.optional),
  changes: ReadChanges.Receipt.pipe(Schema.optional),
  anchors: Schema.Array(Schema.Struct({
    kind: Schema.Literals(["row", "cell", "page", "line", "git"]),
    label: Schema.String, start: Schema.Number, end: Schema.Number,
  })).pipe(Schema.optional),
  extraction: Schema.String.pipe(Schema.optional),
  rendering: Schema.Struct({
    unit: Schema.Literal("utf16"), start: Schema.Number, end: Schema.Number, total: Schema.Number,
  }).pipe(Schema.optional),
  git: Schema.Struct({
    revision: Schema.String, object: Schema.String, kind: Schema.Literals(["blob", "tree"]), path: Schema.String,
  }).pipe(Schema.optional),
  acquired: Schema.Struct({
    unit: Schema.Literals(["bytes", "entries"]),
    ranges: Schema.Array(Range),
    complete: Schema.Boolean,
  }),
  units: Schema.Array(Schema.Struct({
    start: Schema.Number,
    end: Schema.Number,
    sourceStart: Schema.Number,
    sourceEnd: Schema.Number,
    atomic: Schema.Boolean,
  })),
  more: Schema.Boolean,
})
export type Snapshot = typeof Snapshot.Type
export type Acquisition = Snapshot & { readonly content: string }

export interface Candidate {
  readonly acquisition: Acquisition
  /** The exact native model projection before the generic output bound. */
  readonly projectedText: string
  readonly bodyStart: number
  readonly encoded?: boolean
  /** Portion of the retained representation rendered by this invocation. */
  readonly view: { readonly start: number; readonly end: number }
  readonly maximum: { readonly maxLines: number; readonly maxBytes: number }
  readonly nextOperation?: ReadReferences.SourceOperation
  readonly next?: string
  replay?: string
}

export interface Observation {
  readonly sessionID: string
  readonly callID: string
  candidate?: Candidate
  closed: boolean
}

/** Attested data only; no execution, permission or settlement callback is supplied by a tool. */
export const Current = Context.Reference<Observation | undefined>("@orchestra/ReadEvidence/Observation", {
  defaultValue: () => undefined,
})

export class RevisionError extends Schema.TaggedErrorClass<RevisionError>()("ReadTool.RevisionError", {
  resource: Schema.String,
  reason: Schema.Literals(["changed", "unverified", "source"]),
}) {
  override get message() {
    const detail = this.reason === "unverified"
      ? "The source revision can no longer be verified"
      : this.reason === "source" ? "The source identity or kind changed" : "The source changed since this reference"
    return detail + ". Restart with read(" + JSON.stringify({ path: this.resource }) + ")."
  }
}

export const stage = (owner: { sessionID: string; callID: string }, candidate: Candidate) =>
  Effect.gen(function* () {
    const observation = yield* Current
    if (!observation || observation.closed ||
      observation.sessionID !== owner.sessionID || observation.callID !== owner.callID) return
    observation.candidate = candidate
  })

export function snapshot(acquisition: Acquisition): Snapshot {
  return {
    source: acquisition.source,
    revision: acquisition.revision,
    representation: acquisition.representation,
    requested: acquisition.requested,
    ...(acquisition.scope ? { scope: acquisition.scope } : {}),
    ...(acquisition.baseline ? { baseline: acquisition.baseline } : {}),
    ...(acquisition.changes ? { changes: acquisition.changes } : {}),
    ...(acquisition.anchors ? { anchors: acquisition.anchors } : {}),
    ...(acquisition.extraction ? { extraction: acquisition.extraction } : {}),
    ...(acquisition.rendering ? { rendering: acquisition.rendering } : {}),
    ...(acquisition.git ? { git: acquisition.git } : {}),
    acquired: acquisition.acquired,
    units: acquisition.units,
    more: acquisition.more,
  }
}

export function restore(value: unknown, content: string): Acquisition {
  return { ...Schema.decodeUnknownSync(Snapshot)(value), content }
}

export function directoryText(entries: readonly { readonly path: string }[]) {
  return entries.map((entry) => /[\u0000-\u001f\u007f]/.test(entry.path)
    ? JSON.stringify(entry.path) : entry.path).join("\n") || "(no entries in this page)"
}

export function receipt(observation: Observation, output: ToolOutput) {
  const candidate = observation.candidate
  if (!candidate) return
  const acquisition = candidate.acquisition
  const projection = ToolTextProjection.inspect(output, candidate.projectedText)
  const bodyEnd = candidate.encoded ? candidate.projectedText.length
    : candidate.bodyStart + candidate.view.end - candidate.view.start
  const copied = candidate.encoded
    ? projection === undefined ? undefined
      : projection.some((span) => span.sourceStart <= candidate.bodyStart && span.sourceEnd >= bodyEnd)
        ? [candidate.view] : []
    : projection?.flatMap((span) => {
    const start = Math.max(span.sourceStart, candidate.bodyStart)
    const end = Math.min(span.sourceEnd, bodyEnd)
    return start < end ? [{
      start: candidate.view.start + start - candidate.bodyStart,
      end: candidate.view.start + end - candidate.bodyStart,
    }] : []
  })
  const ranges = copied === undefined ? [] : acquisition.units.flatMap((unit) => {
    if (unit.atomic) return copied.some((span) => span.start <= unit.start && span.end >= unit.end)
      ? [{ start: unit.sourceStart, end: unit.sourceEnd }] : []
    return copied.flatMap((span) => {
      const start = Math.max(span.start, unit.start)
      const end = Math.min(span.end, unit.end)
      if (start >= end) return []
      return [{
        start: unit.sourceStart + Buffer.byteLength(acquisition.content.slice(unit.start, start), "utf8"),
        end: unit.sourceStart + Buffer.byteLength(acquisition.content.slice(unit.start, end), "utf8"),
      }]
    })
  })
  const visible = merge(copied ?? [])
  const complete = projection !== undefined && candidate.view.start === 0 &&
    candidate.view.end === acquisition.content.length &&
    (acquisition.content.length === 0 ||
      (visible.length === 1 && visible[0]!.start === 0 && visible[0]!.end === acquisition.content.length))
  return {
    source: acquisition.source,
    revision: acquisition.revision,
    representation: acquisition.representation,
    requested: acquisition.requested,
    ...(acquisition.scope ? { scope: acquisition.scope } : {}),
    ...(acquisition.baseline ? { baseline: acquisition.baseline } : {}),
    ...(acquisition.changes ? { changes: acquisition.changes } : {}),
    ...(acquisition.anchors ? { anchors: acquisition.anchors } : {}),
    ...(acquisition.extraction ? { extraction: acquisition.extraction } : {}),
    ...(acquisition.rendering ? { rendering: acquisition.rendering } : {}),
    ...(acquisition.git ? { git: acquisition.git } : {}),
    acquired: acquisition.acquired,
    delivered: {
      verified: projection !== undefined,
      unit: acquisition.acquired.unit,
      ranges: merge(ranges),
      complete,
    },
    fragment: { unit: "utf16" as const, start: candidate.view.start, end: candidate.view.end },
    ...(acquisition.rendering ? {
      visibleRendering: visible.map((range) => ({
        start: acquisition.rendering!.start + range.start,
        end: acquisition.rendering!.start + range.end,
      })),
    } : {}),
    more: acquisition.more,
    ...(candidate.next ? { next: { ref: candidate.next } } : {}),
    ...(candidate.replay ? { replay: { ref: candidate.replay } } : {}),
  }
}

function merge(input: readonly { readonly start: number; readonly end: number }[]) {
  const result: { start: number; end: number }[] = []
  for (const range of [...input].sort((left, right) => left.start - right.start)) {
    if (range.end <= range.start) continue
    const previous = result.at(-1)
    if (previous && previous.end >= range.start) previous.end = Math.max(previous.end, range.end)
    else result.push({ start: range.start, end: range.end })
  }
  return result
}
