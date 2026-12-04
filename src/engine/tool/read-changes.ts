export * as ReadChanges from "./read-changes.js"

import { Effect, Schema } from "effect"
import { ReadBaselines } from "./read-baselines.js"
import type { ReadEvidence } from "./read-evidence.js"
import type { ReadReferences } from "./read-references.js"
import type { ReadSymbols } from "./read-symbols.js"

const Revision = Schema.Struct({ kind: Schema.Literal("sha256"), digest: Schema.String })
export const Receipt = Schema.Struct({
  baseline: Schema.String, before: Revision, after: Revision,
  scope: ReadBaselines.Scope, unchanged: Schema.Boolean, missing: Schema.Boolean,
  beforeLength: Schema.Number, afterLength: Schema.Number,
})
export type Receipt = typeof Receipt.Type
export const Page = Schema.Struct({
  type: Schema.Literal("changes-page"), representation: Schema.Literal("changes"),
  content: Schema.String,
})

/** UTF-16 replacement against the retained representation, preserving every unchanged code point. */
export function patch(before: string, after: string) {
  let start = 0
  while (start < before.length && start < after.length && before[start] === after[start]) start++
  if (insidePair(before, start) || insidePair(after, start)) start--
  let suffix = 0
  while (suffix < before.length - start && suffix < after.length - start &&
    before[before.length - suffix - 1] === after[after.length - suffix - 1]) suffix++
  if (insidePair(before, before.length - suffix) || insidePair(after, after.length - suffix)) suffix--
  return {
    start, end: before.length - suffix,
    text: after.slice(start, after.length - suffix), removed: before.slice(start, before.length - suffix),
  }
}

/** The read leaf has authorized both the live source and the immutable retained baseline. */
export const render = Effect.fn("ReadChanges.render")(function* (input: {
  id: string
  baseline: ReadReferences.BaselineOperation
  before: string
  acquisition: ReadEvidence.Acquisition
  symbols: ReadSymbols.Interface
}) {
  const acquired = input.acquisition
  if (acquired.revision.kind !== "sha256")
    return yield* new ReadBaselines.BaselineError({ reason: "requires a verifiable current source" })
  const scope = input.baseline.scope
  // A candidate ref fixes a span at this revision even when its selector names multiple spans.
  const sameSelectionRevision = scope.kind === "selection" && acquired.revision.digest === input.baseline.revision.digest
  const current = sameSelectionRevision
    ? { text: acquired.content.slice(scope.start, scope.end), missing: false, scope }
    : yield* select(acquired, scope, input.symbols)
  if (sameSelectionRevision && (scope.end > acquired.content.length || current.text !== input.before ||
    insidePair(acquired.content, scope.start) || insidePair(acquired.content, scope.end)))
    return yield* new ReadBaselines.BaselineError({ reason: "retained selection does not match the verified source span" })
  const change = patch(input.before, current.text)
  const receipt: Receipt = {
    baseline: input.id, before: input.baseline.revision, after: acquired.revision,
    scope, unchanged: input.before === current.text,
    missing: current.missing, beforeLength: input.before.length, afterLength: current.text.length,
  }
  const content = JSON.stringify({
    unit: "utf16", ...receipt,
    patches: receipt.unchanged ? [] : [change],
  })
  if (Buffer.byteLength(content, "utf8") > 8 * 1024 * 1024)
    return yield* new ReadBaselines.BaselineError({ reason: "comparison exceeds the retained diff limit" })
  const acquisition: ReadEvidence.Acquisition = {
    ...acquired, representation: "changes", requested: { offset: 1, select: { since: input.id } },
    content, units: [], more: false, changes: receipt,
  }
  return {
    body: { type: "changes-page" as const, representation: "changes" as const, content },
    comparison: current.missing ? undefined : { text: current.text, scope: current.scope },
    acquisition,
    notice: "Changes to " + ReadBaselines.label(scope) +
      "; apply UTF-16 patches to the retained baseline. No context presence is assumed.",
  }
})

const select = Effect.fn("ReadChanges.select")(function* (
  acquisition: ReadEvidence.Acquisition, scope: ReadBaselines.Scope, symbols: ReadSymbols.Interface,
) {
  const text = acquisition.content
  if (scope.kind === "file") return { text, missing: false, scope }
  if (scope.kind === "lines") {
    // LF is the ordinary read offset convention; CR-only files remain one positional line here.
    const lines = text.match(/[^\n]*\n|[^\n]+$/g) ?? []
    const selected = lines.slice(scope.offset - 1, scope.offset - 1 + scope.count)
    return {
      text: scope.normalization === "literal" ? selected.join("")
        : selected.map((line) => line.replace(/\n$/, "").replace(/\r$/, "")).join("\n"),
      missing: scope.count > 0 && selected.length === 0, scope,
    }
  }
  if ("heading" in scope.select || "pointer" in scope.select) {
    const { ReadSelection } = yield* Effect.promise(() => import("./read-selection.js"))
    const selected = ReadSelection.select(text, scope.select)
    if (selected.kind === "error" && selected.reason === "missing") return { text: "", missing: true, scope }
    if (selected.kind === "error")
      return yield* new ReadBaselines.BaselineError({ reason: "selection cannot be resolved: " + selected.message })
    if (selected.kind !== "selected")
      return yield* new ReadBaselines.BaselineError({ reason: "selection is now ambiguous; read the selection to choose a candidate" })
    return { text: text.slice(selected.span.start, selected.span.end), missing: false,
      scope: { ...scope, start: selected.span.start, end: selected.span.end } }
  }
  const indexed = yield* symbols.inspect(acquisition.source.canonical, text)
  if (!indexed.complete)
    return yield* new ReadBaselines.BaselineError({ reason: "symbol index is incomplete; read the selection or source again" })
  const name = scope.select.symbol
  const selected = indexed.candidates.filter((candidate) => candidate.name === name || candidate.shortName === name)
  if (selected.length === 0) return { text: "", missing: true, scope }
  if (selected.length > 1)
    return yield* new ReadBaselines.BaselineError({ reason: "symbol is now ambiguous; read the selection to choose a candidate" })
  return { text: text.slice(selected[0]!.span.start, selected[0]!.span.end), missing: false,
    scope: { ...scope, start: selected[0]!.span.start, end: selected[0]!.span.end } }
})

function insidePair(text: string, position: number) {
  return position > 0 && position < text.length &&
    text.charCodeAt(position - 1) >= 0xd800 && text.charCodeAt(position - 1) <= 0xdbff &&
    text.charCodeAt(position) >= 0xdc00 && text.charCodeAt(position) <= 0xdfff
}
