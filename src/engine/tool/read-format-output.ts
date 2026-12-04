export * as ReadFormatOutput from "./read-format-output.js"

import { Effect, Schema } from "effect"
import type { ReadFormats } from "./read-formats.js"
import { ReadReferences } from "./read-references.js"
import type { ReadEvidence } from "./read-evidence.js"
import { ReadToolFileSystem } from "./read-filesystem.js"

export const Page = Schema.Struct({
  type: Schema.Literal("format-page"),
  representation: Schema.String,
  content: Schema.String,
  encoding: Schema.Literal("json-fragment").pipe(Schema.optional),
  position: Schema.Number,
  end: Schema.Number,
  total: Schema.Number,
  choices: Schema.Array(Schema.Struct({ name: Schema.String, ref: Schema.String })).pipe(Schema.optional),
})

/** Adapter coordinates describe the normalized rendering. No synthetic content claims literal source bytes. */
export const render = Effect.fn("ReadFormatOutput.render")(function* (input: {
  result: ReadFormats.Result
  select?: ReadFormats.Select
  operation?: ReadReferences.FormatOperation
  limit?: number
  maximum: { maxLines: number; maxBytes: number }
  owner: ReadReferences.Owner
  references: ReadReferences.Interface
}) {
  const result = input.result
  const position = input.operation?.position ?? 0
  const limit = input.operation?.requested.limit ?? input.limit
  const requested = { offset: 1, ...(limit === undefined ? {} : { limit }), select: input.operation?.select ?? input.select }
  const source = { source: result.source, revision: result.revision, maximum: input.maximum, requested }
  // A Git selection always carries the resolved commit, even when the caller originally supplied HEAD.
  const select = result.git
    ? { git: { revision: result.git.revision, ...(result.git.path ? { path: result.git.path } : {}) } }
    : input.operation?.select ?? input.select
  // Navigation IDs are created only at first visibility. Hidden choices must not age or be evicted
  // while a large normalized rendering advances through hundreds of bounded source continuations.
  const choices = [...(input.operation?.choices ?? [])]
  let navigation = navigationFor(result.content, result.choices ?? [], choices)
  let rendering = result.content + (navigation.text ? "\n" + navigation.text : "")
  if (!Number.isSafeInteger(position) || position < 0 || position > rendering.length ||
    navigation.actions.some((action) => action.start < position && position < action.end))
    return yield* new ReadReferences.ReferenceError({ reason: "invalid-operation" })
  let fragment = yield* page(rendering, position, limit, input.maximum, result.source.resource)
  // A copied ref is an atomic action, just as code points and CRLF are atomic source fragments.
  const split = navigation.actions.find((action) => action.start < fragment.end && fragment.end < action.end)
  if (split) {
    if (split.start <= position)
      return yield* new ReadToolFileSystem.ReadOutputBudgetError({ resource: result.source.resource, ...input.maximum })
    fragment = { ...fragment, end: split.start, content: rendering.slice(position, split.start) }
  }
  const visible: { name: string; ref: string }[] = []
  for (const action of navigation.actions) {
    if (action.start < position || action.end > fragment.end) continue
    const index = choices.findIndex((choice) => choice.name === action.choice.name)
    const known = choices[index]
    const available = known ? yield* input.references.resolve(known.ref, input.owner.sessionID).pipe(
      Effect.map(() => true), Effect.catchTag("ReadTool.ReferenceError", () => Effect.succeed(false)),
    ) : false
    // An explicit outer handoff grants no nested refs. A newly visible action is prepared for
    // this recipient; following it still passes the normal source and Git-child permissions.
    const git = "git" in action.choice.select
    const ref = available ? known!.ref : yield* input.references.prepare(input.owner, {
      ...source, kind: "format", representation: result.representation,
      revision: git ? { kind: "unverified" } : result.revision,
      expected: git ? undefined : result.revision.digest,
      select: action.choice.select, position: 0,
      requested: { ...requested, select: action.choice.select },
    })
    if (!/^readref_[a-f0-9]{32}$/.test(ref))
      return yield* new ReadReferences.ReferenceError({ reason: "invalid-operation" })
    const choice = { name: action.choice.name, ref }
    if (index === -1) choices.push(choice)
    else choices[index] = choice
    visible.push(choice)
  }
  navigation = navigationFor(result.content, result.choices ?? [], choices)
  rendering = result.content + (navigation.text ? "\n" + navigation.text : "")
  fragment = { ...fragment, content: rendering.slice(position, fragment.end) }
  const same: ReadReferences.FormatOperation = {
    ...source, kind: "format", representation: result.representation, select,
    expected: result.revision.digest, position: fragment.end, choices, navigation: navigation.text,
    requested: { ...requested, select },
  }
  const nextOperation: ReadReferences.FormatOperation | undefined = fragment.end < rendering.length
    ? same
    : result.next ? {
      ...source, kind: "format", representation: result.representation,
      select: result.next, expected: result.revision.digest, position: 0,
      requested: { ...requested, select: result.next },
    } : undefined
  const next = nextOperation ? yield* input.references.prepare(input.owner, nextOperation) : undefined
  const acquisition: ReadEvidence.Acquisition = {
    ...source, representation: result.representation, content: fragment.content,
    acquired: result.acquired, units: [], more: nextOperation !== undefined,
    anchors: result.anchors,
    extraction: result.notice,
    rendering: { unit: "utf16", start: position, end: fragment.end, total: rendering.length },
    ...(result.git ? { git: result.git } : {}),
  }
  return {
    body: {
      type: "format-page" as const, representation: result.representation,
      content: fragment.content, position, end: fragment.end, total: rendering.length,
      ...(fragment.encoded ? { encoding: "json-fragment" as const } : {}),
      ...(visible.length ? { choices: visible } : {}),
    },
    acquisition, nextOperation, next,
    encoded: fragment.encoded,
    notice: (result.git ? "Git " + result.git.kind + " at commit " + result.git.revision + "."
      : result.representation === "pdf-text" ? "Extracted PDF page text; no OCR. No text can mean scanned or blank."
      : result.representation === "sheet-cells" ?
        (result.notice.includes("first-sheet preview") ? "XLSX first-sheet preview" : "XLSX selected cells") +
        "; formulas/cache separate; no recalculation."
      : result.representation === "csv-rows" ? "CSV data rows; header is separate; literal string values."
      : result.representation === "log-lines" ? "Literal log tail, lines " + (result.anchors[0]?.label ?? "") + "."
      : "Format outline; entries are navigation.") +
      (fragment.encoded ? " JSON fragment: decode text; concatenate." : ""),
  }
})

// Fixed-width inert placeholders never cross the emitted fragment; they keep future coordinates
// deterministic without allocating a live reference. Existing emitted IDs remain byte-for-byte stable.
const PENDING_REF = "pending_" + "0".repeat(32)
function navigationFor(
  content: string,
  choices: NonNullable<ReadFormats.Content["choices"]>,
  prepared: readonly { readonly name: string; readonly ref: string }[],
) {
  let position = content.length + 1
  const lines: string[] = []
  const actions = choices.map((choice) => {
    const ref = prepared.find((entry) => entry.name === choice.name)?.ref ?? PENDING_REF
    const label = JSON.stringify(choice.name) + ": "
    const action = "read(" + JSON.stringify({ ref }) + ")"
    const start = position + label.length
    const line = label + action
    position += line.length + 1
    lines.push(line)
    return { choice, start, end: start + action.length }
  })
  return { text: lines.join("\n"), actions }
}

const page = Effect.fn("ReadFormatOutput.page")(function* (
  text: string, position: number, limit: number | undefined,
  maximum: { maxLines: number; maxBytes: number }, resource: string,
) {
  if (maximum.maxLines < 2 || maximum.maxBytes < 512)
    return yield* new ReadToolFileSystem.ReadOutputBudgetError({ resource, ...maximum })
  const encoded = maximum.maxLines <= 2
  const byteLimit = maximum.maxBytes - Math.min(256, Math.floor(maximum.maxBytes / 2))
  const lineLimit = Math.min(limit ?? ReadToolFileSystem.MAX_READ_LINES,
    encoded ? ReadToolFileSystem.MAX_READ_LINES : maximum.maxLines - 2)
  let bytes = encoded ? Buffer.byteLength(JSON.stringify({ text: "" }), "utf8") : 0
  let length = 0
  let lines = 0
  for (const match of text.slice(position).matchAll(/\r\n|[\s\S]/gu)) {
    const character = match[0]
    const size = Buffer.byteLength(encoded ? JSON.stringify(character).slice(1, -1) : character, "utf8")
    if (bytes + size > byteLimit || lines >= lineLimit) break
    bytes += size
    length += character.length
    if (/[\r\n]/.test(character)) lines++
  }
  if (length === 0 && position < text.length)
    return yield* new ReadToolFileSystem.ReadOutputBudgetError({ resource, ...maximum })
  return { content: text.slice(position, position + length), end: position + length, encoded }
})
