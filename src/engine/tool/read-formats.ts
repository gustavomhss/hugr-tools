export * as ReadFormats from "./read-formats.js"

import { createHash } from "node:crypto"
import path from "node:path"
import { Context, Effect, Layer, Option, Schema } from "effect"
import { makeLocationNode } from "../effect/app-node.js"
import { FSUtil } from "../fs-util.js"
import { GitCli } from "../git-cli.js"
import { OutputInspector } from "../output-inspector.js"
import { ToolSafety } from "../tool-safety.js"
import { ReadEvidence } from "./read-evidence.js"
import type { ReadFormatGit } from "./read-format-git.js"
import { ReadFormatSelect } from "./read-format-select.js"

export const MAX_SOURCE_BYTES = 4 * 1024 * 1024
export type Select = ReadFormatSelect.Input | { readonly outline: true }
export class FormatError extends Schema.TaggedErrorClass<FormatError>()("ReadTool.FormatError", {
  reason: Schema.Literals(["unsupported", "invalid", "range", "encoding", "limit", "unavailable"]),
  detail: Schema.String,
}) {
  override get message() { return this.detail }
}
export interface Anchor {
  readonly kind: "row" | "cell" | "page" | "line" | "git"
  readonly label: string
  /** Half-open UTF-16 range of this anchor in the normalized rendering, never a source byte range. */
  readonly start: number
  readonly end: number
}
export interface Content {
  readonly representation: "csv-rows" | "sheet-cells" | "pdf-text" | "log-lines" |
    "git-blob" | "git-tree" | "format-outline"
  readonly content: string
  readonly anchors: readonly Anchor[]
  readonly notice: string
  readonly next?: ReadFormatSelect.Input
  readonly choices?: readonly { readonly name: string; readonly select: ReadFormatSelect.Input }[]
  readonly git?: {
    readonly revision: string
    readonly object: string
    readonly kind: "blob" | "tree"
    readonly path: string
  }
}
export interface Result extends Content {
  readonly source: { readonly canonical: string; readonly resource: string; readonly kind: "file" | "directory"; readonly gitCommonDir?: string }
  readonly revision: { readonly kind: "sha256"; readonly digest: string }
  readonly acquired: {
    readonly unit: "bytes"
    readonly ranges: readonly { readonly start: number; readonly end: number }[]
    readonly complete: true
  }
}
export interface Request {
  readonly path: string
  readonly canonical?: string
  readonly resource: string
  readonly select?: Select
  readonly expected?: string
  readonly gitPlacement?: ReadFormatGit.Placement
}
export type Error = FSUtil.Error | FormatError | ReadEvidence.RevisionError | ToolSafety.Denied
export interface Interface {
  readonly read: (request: Request) => Effect.Effect<Result, Error>
  readonly gitPlacement: (repository: string) => Effect.Effect<ReadFormatGit.Placement, FSUtil.Error | FormatError>
}
export class Service extends Context.Service<Service, Interface>()("@orchestra/ReadFormats") {}

export const gitPlacement = Effect.fn("ReadFormats.gitPlacement")(function* (
  fs: FSUtil.Interface, repository: string,
) {
  const { ReadFormatGit } = yield* Effect.promise(() => import("./read-format-git.js"))
  return yield* ReadFormatGit.discover(fs, repository)
})

/** No permissions are inferred here. The read leaf authorizes the source and every Git child path first. */
export const read = Effect.fn("ReadFormats.read")(function* (
  fs: FSUtil.Interface, git: GitCli.Interface, input: Request,
) {
  const canonical = yield* fs.realPath(input.path)
  if (!FSUtil.samePath(input.canonical ?? input.path, canonical))
    return yield* new ReadEvidence.RevisionError({ resource: input.resource, reason: "source" })
  const selected = input.select
  if (selected && "git" in selected) {
    const placement = input.gitPlacement
    if (!placement || path.relative(FSUtil.normalizePath(canonical), placement.repository) !== "")
      return yield* new FormatError({ reason: "invalid", detail: "Git reading requires authorized repository storage." })
    const { ReadFormatGit } = yield* Effect.promise(() => import("./read-format-git.js"))
    const result = yield* ReadFormatGit.read(fs, git, placement, selected.git)
    return yield* finish(input, canonical, "directory", result.bytes, result.content, placement.linked ? placement.commonDir : undefined)
  }
  const bytes = yield* capture(fs, canonical, input.resource)
  // Verify the same acquisition before parsers can mask a rotation, truncation or replacement with a format error.
  const digest = createHash("sha256").update(bytes).digest("hex")
  if (input.expected !== undefined && input.expected !== digest)
    return yield* new ReadEvidence.RevisionError({ resource: input.resource, reason: "changed" })
  const ext = path.extname(canonical).toLowerCase()
  const content = selected && "log" in selected ? yield* log(bytes, selected.log.tail)
    : (ext === ".csv" || ext === ".tsv") && selected
      ? yield* csv(bytes, ext === ".tsv" ? "\t" : ",", selected)
      : ext === ".xlsx" || ext === ".pdf"
        ? yield* Effect.gen(function* () {
          const { ReadFormatDocument } = yield* Effect.promise(() => import("./read-format-document.js"))
          return yield* ReadFormatDocument.read(bytes, ext === ".xlsx" ? "xlsx" : "pdf", selected)
        })
        : yield* new FormatError({ reason: "unsupported",
          detail: "This format selection is unsupported for " + input.resource +
            ". Use CSV/TSV rows, XLSX cells, PDF pages, log.tail, or a Git repository selection." })
  return yield* finish(input, canonical, "file", bytes, content)
})

const capture = Effect.fn("ReadFormats.capture")(function* (fs: FSUtil.Interface, path: string, resource: string) {
  const before = yield* fs.pathIdentity(path)
  if (!before.isFile())
    return yield* new FormatError({ reason: "unsupported", detail: "Format extraction requires a file." })
  return yield* Effect.scoped(Effect.gen(function* () {
    const file = yield* fs.open(path, { flag: "r" })
    const held = yield* fs.fileIdentity(file)
    if (!held.isFile() || !FSUtil.sameIdentity(before, held) || !FSUtil.samePath(path, yield* fs.realPath(path)) ||
      !FSUtil.sameIdentity(held, yield* fs.pathIdentity(path)))
      return yield* new ReadEvidence.RevisionError({ resource, reason: "source" })
    if (held.size > MAX_SOURCE_BYTES)
      return yield* new FormatError({ reason: "limit", detail: "Format extraction is limited to 4 MiB sources. Narrow or split the source first." })
    const chunks: Uint8Array[] = []
    let size = 0
    while (true) {
      const chunk = yield* file.readAlloc(Math.min(64 * 1024, MAX_SOURCE_BYTES + 1 - size))
      if (Option.isNone(chunk)) break
      size += chunk.value.length
      if (size > MAX_SOURCE_BYTES)
        return yield* new FormatError({ reason: "limit", detail: "The source grew beyond the 4 MiB extraction limit; no partial result was returned." })
      chunks.push(chunk.value)
    }
    return Buffer.concat(chunks, size)
  }))
})

const finish = Effect.fn("ReadFormats.finish")(function* (
  input: Request, canonical: string, kind: "file" | "directory", bytes: Uint8Array, content: Content, gitCommonDir?: string,
): Effect.fn.Return<Result, FormatError | ReadEvidence.RevisionError | ToolSafety.Denied> {
  const digest = createHash("sha256").update(bytes).digest("hex")
  if (input.expected !== undefined && input.expected !== digest)
    return yield* new ReadEvidence.RevisionError({ resource: input.resource, reason: "changed" })
  if (Buffer.byteLength(content.content, "utf8") > MAX_SOURCE_BYTES)
    return yield* new FormatError({ reason: "limit", detail: "The extracted rendering exceeds 4 MiB. Select a smaller row, cell or page range." })
  const inspection = OutputInspector.make()
  const reason = inspection.push(content.content) ?? inspection.finish()
  if (reason) return yield* new ToolSafety.Denied({ reason })
  return {
    ...content,
    source: { canonical, resource: input.resource, kind, ...(gitCommonDir ? { gitCommonDir } : {}) },
    revision: { kind: "sha256", digest },
    acquired: { unit: "bytes", ranges: bytes.length ? [{ start: 0, end: bytes.length }] : [], complete: true },
  }
})

export const decode = (bytes: Uint8Array) => Effect.try({
  try: () => new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes),
  catch: (error) => {
    if (error instanceof TypeError)
      return new FormatError({ reason: "encoding", detail: "Source is not valid UTF-8. Convert it explicitly before reading." })
    throw error
  },
})

const csv = Effect.fn("ReadFormats.csv")(function* (bytes: Uint8Array, delimiter: string, select: Select) {
  if (!("rows" in select) && !("outline" in select))
    return yield* new FormatError({ reason: "unsupported", detail: "CSV/TSV selection uses select:{rows:{from:1,to:100}}; the first record is the header." })
  const { parse } = yield* Effect.promise(() => import("../capability/sheet/csv.js"))
  const { Failure } = yield* Effect.promise(() => import("../capability/document/work.js"))
  const rows = yield* Effect.try({
    try: () => parse(bytes, delimiter),
    catch: (error) => {
      if (error instanceof TypeError)
        return new FormatError({ reason: "encoding", detail: "CSV/TSV requires UTF-8. Convert its encoding explicitly." })
      if (error instanceof Failure)
        return new FormatError({ reason: error.code === "quota_exceeded" ? "limit" : "invalid",
          detail: "CSV/TSV is malformed or exceeds 10,000 cells, 256 columns or 4,096 characters per cell." })
      throw error
    },
  })
  const header = rows[0] ?? []
  const total = Math.max(0, rows.length - 1)
  if ("outline" in select)
    return {
      representation: "format-outline" as const, content: JSON.stringify({ header, dataRows: total, delimiter, encoding: "UTF-8" }),
      anchors: [], choices: total ? [{ name: "Data rows 1-" + Math.min(100, total), select: { rows: { from: 1 } } }] : [],
      notice: "CSV schema. The first record is the header; data rows are 1-based. Values are literal strings; formulas are not evaluated.",
    }
  const from = select.rows.from
  const to = select.rows.to ?? total
  if (from < 1 || to < from && total !== 0 || from > total && !(total === 0 && from === 1) ||
    select.rows.to !== undefined && to > total)
    return yield* new FormatError({ reason: "range", detail: "CSV data-row range is outside 1-" + total + ". The header is not a data row." })
  const end = Math.min(to, from + 99)
  const lines = [JSON.stringify({ header })]
  const anchors: Anchor[] = []
  let length = lines[0]!.length + 1
  rows.slice(from, end + 1).forEach((values, i) => {
    const line = JSON.stringify({ row: from + i, values })
    anchors.push({ kind: "row", label: String(from + i), start: length, end: length + line.length })
    lines.push(line)
    length += line.length + 1
  })
  return {
    representation: "csv-rows" as const, content: lines.join("\n"), anchors,
    notice: "Normalized CSV rows; first record shown separately as header. Data rows " + (total ? from + "-" + end : "none") +
      " of " + total + ". Quoted newlines/delimiters are decoded; strings are not calculated.",
    ...(end < to ? { next: { rows: { from: end + 1, to } } } : {}),
  }
})

const log = Effect.fn("ReadFormats.log")(function* (bytes: Uint8Array, tail: number) {
  const text = yield* decode(bytes)
  if (text.includes("\0"))
    return yield* new FormatError({ reason: "unsupported", detail: "A log window requires UTF-8 text, not binary content." })
  const starts = [0]
  const breaks = /\r\n|\r|\n/g
  for (const match of text.matchAll(breaks)) {
    const end = match.index + match[0].length
    if (end < text.length) starts.push(end)
  }
  const first = Math.max(0, starts.length - tail)
  const start = starts[first]!
  const content = text.slice(start)
  return {
    representation: "log-lines" as const, content,
    anchors: [{ kind: "line" as const, label: (first + 1) + "-" + starts.length, start: 0, end: content.length }],
    notice: "Literal UTF-8 log tail, lines " + (first + 1) + "-" + starts.length +
      ". Continuation is bound to this acquisition; rotation, truncation or edits require restarting. No timestamp filter was applied.",
  }
})

const layer = Layer.effect(Service, Effect.gen(function* () {
  const fs = yield* FSUtil.Service
  const git = yield* GitCli.Service
  return Service.of({ read: (input) => read(fs, git, input), gitPlacement: (repository) => gitPlacement(fs, repository) })
}))
export const node = makeLocationNode({ service: Service, layer, deps: [FSUtil.node, GitCli.node] })
