export * as ReadBaselines from "./read-baselines.js"

import { Effect, Schema } from "effect"
import type { ReadEvidence } from "./read-evidence.js"
import { ReadReferences } from "./read-references.js"
import { ReadSelect } from "./read-select.js"

/** Positional line windows are deliberately not claims about a logical region after edits. */
export const Scope = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("file") }),
  Schema.Struct({
    kind: Schema.Literal("lines"), offset: Schema.Number, count: Schema.Number,
    normalization: Schema.Literals(["lf", "literal"]),
  }),
  Schema.Struct({
    kind: Schema.Literal("selection"), select: ReadSelect.Selection,
    start: Schema.Number, end: Schema.Number,
  }),
])
export type Scope = typeof Scope.Type
export const Receipt = Schema.Struct({ id: Schema.String, scope: Scope })
export type Receipt = typeof Receipt.Type

export class BaselineError extends Schema.TaggedErrorClass<BaselineError>()("ReadTool.BaselineError", {
  reason: Schema.String,
}) {
  override get message() {
    return "Cannot compare read baseline: " + this.reason + ". Read the path or selection again to obtain a new baseline ID."
  }
}

/** Captures the exact represented scope, never unseen whole-file content merely because its hash is known. */
export const capture = Effect.fn("ReadBaselines.capture")(function* (input: {
  acquisition: ReadEvidence.Acquisition
  sourceText?: string
  comparison?: { text: string; scope: Scope; representation?: string }
  representation?: string
  owner: ReadReferences.Owner
  references: ReadReferences.Interface
  maximum: { maxLines: number; maxBytes: number }
}) {
  const source = input.acquisition
  if (source.source.kind !== "file" || source.revision.kind !== "sha256") return
  const comparison = input.comparison ?? represented(source, input.sourceText)
  if (!comparison) return
  // The optional ID must not force an otherwise complete ordinary read into generic recovery.
  const header = "Baseline " + label(comparison.scope) + ": readbase_" + "0".repeat(32) + "\n"
  if (source.representation === "utf8" &&
    (source.content.split("\n").length + 1 > input.maximum.maxLines ||
      Buffer.byteLength(source.content + header, "utf8") > input.maximum.maxBytes)) return
  const artifact = yield* input.references.retain(input.owner, comparison.text)
  const id = yield* input.references.prepare(input.owner, {
    kind: "baseline", source: source.source, revision: source.revision,
    representation: input.representation ?? comparison.representation ?? source.representation, requested: source.requested,
    maximum: input.maximum, artifact, scope: comparison.scope,
  })
  return { id, scope: comparison.scope }
})

export const resolve = Effect.fn("ReadBaselines.resolve")(function* (
  references: ReadReferences.Interface, id: string, sessionID: string,
) {
  return yield* references.resolveBaseline(id, sessionID).pipe(
    Effect.mapError((error) => new BaselineError({ reason: error.reason })),
  )
})

export function label(scope: Scope) {
  if (scope.kind === "file") return "file"
  if (scope.kind === "selection") return "acquired selection"
  return "lines " + scope.offset + "–" + (scope.offset + scope.count - 1) + " (positions)"
}

function represented(source: ReadEvidence.Acquisition, text?: string): { text: string; scope: Scope; representation?: string } | undefined {
  if (source.representation === "utf8" && !source.more)
    return { text: source.content, scope: { kind: "file" } }
  if (source.representation === "text-lines" && source.units.length === 0 &&
    source.acquired.complete && source.acquired.ranges.length === 0)
    return { text: "", scope: { kind: "file" }, representation: "utf8" }
  if (source.representation === "text-lines")
    return {
      text: source.content,
      scope: { kind: "lines", offset: source.requested.offset, count: Math.max(1, source.units.length), normalization: "lf" },
    }
  if (source.representation === "line-chunks") {
    const entries = source.content.split("\n").filter(Boolean).map((line) =>
      Schema.decodeUnknownSync(Schema.Struct({ line: Schema.Number, text: Schema.String }))(JSON.parse(line)))
    if (!entries.length) return
    return {
      text: entries.map((entry) => entry.text).join(""),
      scope: {
        kind: "lines", offset: entries[0]!.line,
        count: entries.at(-1)!.line - entries[0]!.line + 1, normalization: "literal",
      },
    }
  }
  const select = source.requested.select
  if (source.representation === "source-span" && source.scope && text !== undefined && select &&
    ("symbol" in select || "heading" in select || "pointer" in select)) {
    return {
      text: text.slice(source.scope.start, source.scope.end),
      scope: { kind: "selection", select, start: source.scope.start, end: source.scope.end },
    }
  }
}
