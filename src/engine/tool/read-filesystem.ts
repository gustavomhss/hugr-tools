export * as ReadToolFileSystem from "./read-filesystem.js"

import path from "path"
import { createHash } from "node:crypto"
import { pathToFileURL } from "url"
import { Context, Effect, Layer, Option, Schema } from "effect"
import { FileSystem } from "../filesystem.js"
import { FSUtil } from "../fs-util.js"
import { makeLocationNode } from "../effect/app-node.js"
import { AbsolutePath, PositiveInt, RelativePath } from "../schema.js"
import { OutputInspector } from "../output-inspector.js"
import { ToolSafety } from "../tool-safety.js"
import { ReadEvidence } from "./read-evidence.js"

export const MAX_READ_LINES = 2_000
export const MAX_READ_BYTES = 50 * 1024
export const MAX_MEDIA_INGEST_BYTES = 20 * 1024 * 1024
export const MAX_TRACKED_BYTES = 4 * 1024 * 1024
const MAX_LINE_LENGTH = 2_000
// Leave room for ordinary continuation text; the registry still applies the final configured output budget.
const PAGE_LINES = MAX_READ_LINES - 2
const PAGE_BYTES = MAX_READ_BYTES - 512

export class BinaryFileError extends Schema.TaggedErrorClass<BinaryFileError>()("ReadTool.BinaryFileError", {
  resource: Schema.String,
}) {
  override get message() {
    return `Cannot read binary file: ${this.resource}`
  }
}

export class MediaIngestLimitError extends Schema.TaggedErrorClass<MediaIngestLimitError>()(
  "ReadTool.MediaIngestLimitError",
  {
    resource: Schema.String,
    maximumBytes: Schema.Number,
  },
) {
  override get message() {
    return `Media exceeds ${this.maximumBytes} byte ingestion limit: ${this.resource}`
  }
}

export class ReadAcquisitionLimitError extends Schema.TaggedErrorClass<ReadAcquisitionLimitError>()(
  "ReadTool.ReadAcquisitionLimitError",
  {
    resource: Schema.String,
    maximumBytes: Schema.Number,
  },
) {
  override get message() {
    return `Read acquisition exceeds ${this.maximumBytes} bytes: ${this.resource}. A growing file or one oversized source line cannot be captured safely; no partial read was returned.`
  }
}

export class ReadSelectionLimitError extends Schema.TaggedErrorClass<ReadSelectionLimitError>()(
  "ReadTool.ReadSelectionLimitError",
  { resource: Schema.String },
) {
  override get message() {
    return `Structural selection requires UTF-8 text no larger than ${MAX_TRACKED_BYTES} bytes: ${this.resource}. Use a path read with offset/limit for larger files.`
  }
}

export class ReadOutputBudgetError extends Schema.TaggedErrorClass<ReadOutputBudgetError>()(
  "ReadTool.ReadOutputBudgetError",
  {
    resource: Schema.String,
    maxLines: Schema.Number,
    maxBytes: Schema.Number,
  },
) {
  override get message() {
    return `Read output budget cannot support paged recovery for ${this.resource}: at least 2 lines and 512 bytes are required (configured ${this.maxLines} lines and ${this.maxBytes} bytes).`
  }
}

export class MalformedUtf8Error extends Schema.TaggedErrorClass<MalformedUtf8Error>()("ReadTool.MalformedUtf8Error", {
  resource: Schema.String,
}) {
  override get message() {
    return `File is not valid UTF-8: ${this.resource}`
  }
}

export class OffsetOutOfRangeError extends Schema.TaggedErrorClass<OffsetOutOfRangeError>()(
  "ReadTool.OffsetOutOfRangeError",
  { offset: Schema.Number },
) {
  override get message() {
    return `Offset ${this.offset} is out of range`
  }
}

export class PathKindError extends Schema.TaggedErrorClass<PathKindError>()("ReadTool.PathKindError", {
  resource: Schema.String,
  expected: Schema.Literals(["a file", "a file or directory"]),
}) {
  override get message() {
    return `Path is not ${this.expected}: ${this.resource}`
  }
}

export type InspectError = FSUtil.Error | PathKindError | ReadEvidence.RevisionError
export type ReadError =
  | FSUtil.Error
  | BinaryFileError
  | MediaIngestLimitError
  | ReadAcquisitionLimitError
  | ReadOutputBudgetError
  | ReadSelectionLimitError
  | MalformedUtf8Error
  | OffsetOutOfRangeError
  | PathKindError
  | ReadEvidence.RevisionError
  | ToolSafety.Denied

export const PageInput = Schema.Struct({
  offset: PositiveInt.pipe(Schema.optional),
  limit: PositiveInt.check(Schema.isLessThanOrEqualTo(MAX_READ_LINES)).pipe(Schema.optional),
})
export type PageInput = typeof PageInput.Type

export class TextPage extends Schema.Class<TextPage>("ReadTool.TextPage")({
  type: Schema.Literal("text-page"),
  content: Schema.String,
  representation: Schema.Literal("line-chunks").pipe(Schema.optional),
  mime: Schema.String,
  offset: PositiveInt,
  truncated: Schema.Boolean,
  next: PositiveInt.pipe(Schema.optional),
}) {}

export class ListPage extends Schema.Class<ListPage>("ReadTool.ListPage")({
  entries: Schema.Array(FileSystem.Entry),
  truncated: Schema.Boolean,
  next: PositiveInt.pipe(Schema.optional),
}) {}

export interface OutputLimits {
  readonly maxLines: number
  readonly maxBytes: number
}

export interface Interface {
  readonly inspect: (path: AbsolutePath) => Effect.Effect<"file" | "directory", InspectError>
  readonly read: (
    path: AbsolutePath,
    resource: string,
    page?: PageInput,
    limits?: OutputLimits,
    representation?: "text-lines" | "line-chunks" | "utf8",
    expected?: string,
  ) => Effect.Effect<FileSystem.Content | TextPage, ReadError>
  readonly list: (path: AbsolutePath, page?: PageInput) => Effect.Effect<ListPage, InspectError>
}

export class Service extends Context.Service<Service, Interface>()("@orchestra/ReadToolFileSystem") {}

const observations = new WeakMap<object, Readonly<{ digest?: string; acquisition?: ReadEvidence.Acquisition }>>()

/** Internal acquisition evidence; absent on fabricated/copied outputs, never included in the public schema. */
export function observation(content: FileSystem.Content | TextPage | ListPage) {
  return observations.get(content)
}

const extensions = new Set([
  ".zip",
  ".tar",
  ".gz",
  ".exe",
  ".dll",
  ".so",
  ".class",
  ".jar",
  ".war",
  ".7z",
  ".doc",
  ".docx",
  ".xls",
  ".xlsx",
  ".ppt",
  ".pptx",
  ".odt",
  ".ods",
  ".odp",
  ".bin",
  ".dat",
  ".obj",
  ".o",
  ".a",
  ".lib",
  ".wasm",
  ".pyc",
  ".pyo",
])
const startsWith = (bytes: Uint8Array, prefix: number[]) => prefix.every((value, index) => bytes[index] === value)
const imageMime = (bytes: Uint8Array) => {
  if (startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "image/png"
  if (startsWith(bytes, [0xff, 0xd8, 0xff])) return "image/jpeg"
  if (startsWith(bytes, [0x47, 0x49, 0x46, 0x38])) return "image/gif"
  if (startsWith(bytes, [0x52, 0x49, 0x46, 0x46]) && startsWith(bytes.subarray(8), [0x57, 0x45, 0x42, 0x50]))
    return "image/webp"
}
const binary = (resource: string, bytes: Uint8Array) => {
  if (extensions.has(path.extname(resource).toLowerCase())) return true
  if (bytes.length === 0) return false
  let nonPrintable = 0
  for (const byte of bytes) {
    if (byte === 0) return true
    if (byte < 9 || (byte > 13 && byte < 32)) nonPrintable++
  }
  return nonPrintable / bytes.length > 0.3
}
const decodeUtf8 = (resource: string, decoder: TextDecoder, bytes?: Uint8Array) =>
  Effect.try({
    try: () => decoder.decode(bytes, { stream: bytes !== undefined }),
    catch: (error) => {
      if (error instanceof TypeError) return new MalformedUtf8Error({ resource })
      throw error
    },
  })
const decodeChunk = (resource: string, decoder: TextDecoder, bytes: Uint8Array) =>
  bytes.includes(0) ? Effect.fail(new BinaryFileError({ resource })) : decodeUtf8(resource, decoder, bytes)

const verifyCanonical = Effect.fnUntraced(function* (fs: FSUtil.Interface, input: string, resource: string) {
  const real = yield* fs.realPath(input)
  if (!FSUtil.samePath(input, real))
    return yield* new ReadEvidence.RevisionError({ resource, reason: "source" })
})

export const inspect = Effect.fn("ReadTool.inspect")(function* (fs: FSUtil.Interface, input: string) {
  yield* verifyCanonical(fs, input, input)
  const info = yield* fs.pathIdentity(input)
  const type = info.isFile() ? "file" : info.isDirectory() ? "directory" : undefined
  if (!type) return yield* Effect.fail(new PathKindError({ resource: input, expected: "a file or directory" }))
  return type
})

export const read = Effect.fn("ReadTool.read")(function* (
  fs: FSUtil.Interface,
  input: string,
  resource: string,
  page: PageInput = {},
  limits: OutputLimits = { maxLines: MAX_READ_LINES, maxBytes: MAX_READ_BYTES },
  representation?: "text-lines" | "line-chunks" | "utf8",
  expected?: string,
) {
  const real = input
  yield* verifyCanonical(fs, real, resource)
  const before = yield* fs.pathIdentity(real)
  if (!before.isFile()) return yield* new PathKindError({ resource, expected: "a file" })
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const file = yield* fs.open(real, { flag: "r" })
      const held = yield* fs.fileIdentity(file)
      // Pin the actual open descriptor before deriving or returning any file contents.
      if (!held.isFile() || !FSUtil.sameIdentity(before, held))
        return yield* new ReadEvidence.RevisionError({ resource, reason: "source" })
      yield* verifyCanonical(fs, real, resource)
      if (!FSUtil.sameIdentity(held, yield* fs.pathIdentity(real)))
        return yield* new ReadEvidence.RevisionError({ resource, reason: "source" })
      // Hash and render one bounded acquisition. A second read of the path could observe another revision.
      const captured = held.size <= MAX_TRACKED_BYTES
        ? yield* Effect.gen(function* () {
            const chunks: Uint8Array[] = []
            let total = 0
            while (true) {
              const chunk = yield* file.readAlloc(Math.min(64 * 1024, MAX_TRACKED_BYTES + 1 - total))
              if (Option.isNone(chunk)) break
              total += chunk.value.length
              if (total > MAX_TRACKED_BYTES)
                return yield* Effect.fail(new ReadAcquisitionLimitError({ resource, maximumBytes: MAX_TRACKED_BYTES }))
              chunks.push(chunk.value)
            }
            return Buffer.concat(chunks, total)
          })
        : undefined
      const evidence = Object.freeze({
        digest: captured === undefined ? undefined : createHash("sha256").update(captured).digest("hex"),
      })
      // A prepared continuation verifies this same acquisition before page or format errors can mask a changed source.
      if (expected !== undefined) {
        if (evidence.digest === undefined)
          return yield* new ReadEvidence.RevisionError({ resource, reason: "unverified" })
        if (evidence.digest !== expected)
          return yield* new ReadEvidence.RevisionError({ resource, reason: "changed" })
      }
      if (representation === "utf8" && captured === undefined)
        return yield* new ReadSelectionLimitError({ resource })
      let acquiredBytes = captured?.length ?? 0
      let acquiredComplete = captured !== undefined
      const attest = <T extends FileSystem.Content | TextPage>(
        content: T,
        rendered?: Pick<ReadEvidence.Acquisition, "representation" | "content" | "units" | "more">,
      ) => {
        observations.set(content, Object.freeze({
          ...evidence,
          ...(rendered ? { acquisition: freezeAcquisition({
            source: { canonical: real, resource, kind: "file" },
            revision: evidence.digest === undefined ? { kind: "unverified" } : { kind: "sha256", digest: evidence.digest },
            requested: { offset: page.offset ?? 1, ...(page.limit === undefined ? {} : { limit: page.limit }) },
            acquired: {
              unit: "bytes", ranges: acquiredBytes ? [{ start: 0, end: acquiredBytes }] : [], complete: acquiredComplete,
            },
            ...rendered,
          }) } : {}),
        }))
        return content
      }
      let position = 0
      const readChunk = (maximum: number) => captured === undefined
        ? file.readAlloc(maximum).pipe(Effect.map((chunk) => {
            if (Option.isNone(chunk)) acquiredComplete = true
            if (Option.isSome(chunk)) acquiredBytes += chunk.value.length
            return chunk
          }))
        : Effect.sync(() => {
            if (position >= captured.length) return Option.none<Uint8Array>()
            const chunk = captured.subarray(position, position + maximum)
            position += chunk.length
            return Option.some<Uint8Array>(chunk)
          })
      const size = captured?.length ?? Number(held.size)
      const first = Option.getOrElse(
        yield* readChunk(Math.min(64 * 1024, size || 4 * 1024)),
        () => new Uint8Array(),
      )
      const mime = imageMime(first)
      if (mime) {
        if (size > MAX_MEDIA_INGEST_BYTES)
          return yield* Effect.fail(new MediaIngestLimitError({ resource, maximumBytes: MAX_MEDIA_INGEST_BYTES }))
        const chunks = [first]
        let total = first.length
        while (total <= MAX_MEDIA_INGEST_BYTES) {
          const chunk = yield* readChunk(Math.min(64 * 1024, MAX_MEDIA_INGEST_BYTES + 1 - total))
          if (Option.isNone(chunk)) break
          chunks.push(chunk.value)
          total += chunk.value.length
        }
        if (total > MAX_MEDIA_INGEST_BYTES)
          return yield* Effect.fail(new MediaIngestLimitError({ resource, maximumBytes: MAX_MEDIA_INGEST_BYTES }))
        return attest({
          uri: pathToFileURL(real).href,
          name: path.basename(real),
          content: Buffer.concat(
            chunks.map((chunk) => Buffer.from(chunk)),
            total,
          ).toString("base64"),
          encoding: "base64" as const,
          mime,
        })
      }
      if (startsWith(first, [0x25, 0x50, 0x44, 0x46]) || extensions.has(path.extname(resource).toLowerCase()))
        return yield* Effect.fail(new BinaryFileError({ resource }))
      const inspector = OutputInspector.make()
      const inspectChunk = (chunk: Uint8Array) => {
        const reason = inspector.push(chunk)
        return reason ? Effect.fail(new ToolSafety.Denied({ reason })) : Effect.void
      }
      yield* inspectChunk(first)
      const paged = representation !== "utf8" && (representation !== undefined || size > Math.min(MAX_READ_BYTES, limits.maxBytes) ||
        page.offset !== undefined || page.limit !== undefined ||
        (captured !== undefined && captured.reduce((count, byte) => count + (byte === 10 ? 1 : 0), 1) > limits.maxLines))
      if (!paged) {
        if (binary(resource, first)) return yield* Effect.fail(new BinaryFileError({ resource }))
        // A BOM is source content too; preserving it keeps replay of the acquisition literal.
        const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })
        const text = [yield* decodeUtf8(resource, decoder, first)]
        while (true) {
          const chunk = yield* readChunk(64 * 1024)
          if (Option.isNone(chunk)) break
          yield* inspectChunk(chunk.value)
          text.push(yield* decodeChunk(resource, decoder, chunk.value))
        }
        text.push(yield* decodeUtf8(resource, decoder))
        const reason = inspector.finish()
        if (reason) return yield* new ToolSafety.Denied({ reason })
        const content = text.join("")
        return attest({
          uri: pathToFileURL(real).href,
          name: path.basename(real),
          content,
          encoding: "utf8" as const,
          mime: FSUtil.mimeType(real),
        }, {
          representation: "utf8", content, more: false,
          units: [{ start: 0, end: content.length, sourceStart: 0, sourceEnd: acquiredBytes, atomic: false }],
        })
      }
      if (limits.maxLines < 2 || limits.maxBytes < 512)
        return yield* Effect.fail(new ReadOutputBudgetError({ resource, ...limits }))
      // The model projection reserves one metadata line. Its UTF-8 header, including the newline, must fit this reserve.
      const reservedBytes = Math.min(512, Math.floor(limits.maxBytes / 2))
      const pageBytes = Math.min(PAGE_BYTES, limits.maxBytes - reservedBytes)
      const pageLines = Math.min(PAGE_LINES, limits.maxLines - 1)
      const offset = page.offset ?? 1
      const limit = Math.min(page.limit ?? pageLines, pageLines)
      const lines: { line: number; text: string; raw: string; sourceStart: number }[] = []
      const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })
      let pending = ""
      let pendingBytes = 0
      let line = 1
      let sourcePosition = 0
      let lineStart = 0
      let bytes = 0
      let next: number | undefined
      const append = (raw: string) => {
        if (line < offset) {
          line++
          return true
        }
        if (lines.length >= limit || bytes >= pageBytes) {
          next = line
          return false
        }
        const body = raw.endsWith("\n") ? raw.slice(0, -1) : raw
        const text = body.endsWith("\r") ? body.slice(0, -1) : body
        const size = Buffer.byteLength(text, "utf-8") + (lines.length > 0 ? 1 : 0)
        // One oversized first line is kept complete, then the registry retains/bounds its chunk representation.
        if (lines.length > 0 && bytes + size > pageBytes) {
          next = line
          return false
        }
        lines.push({ line, text, raw, sourceStart: lineStart })
        bytes += size
        line++
        return true
      }
      const consumeChunk = Effect.fnUntraced(function* (chunk: Uint8Array) {
        let start = 0
        while (start < chunk.length) {
          if (lines.length >= limit || bytes >= pageBytes) {
            next = line
            return false
          }
          const newline = chunk.indexOf(10, start)
          const end = newline === -1 ? chunk.length : newline + 1
          const segment = chunk.subarray(start, end)
          sourcePosition += segment.length
          if (binary(resource, segment)) return yield* Effect.fail(new BinaryFileError({ resource }))
          const text = yield* decodeUtf8(resource, decoder, segment)
          if (line >= offset) {
            pendingBytes += segment.length
            // A later line that cannot fit belongs to the next page; do not ingest its unneeded tail.
            if (lines.length > 0 && bytes + pendingBytes > pageBytes + 2) {
              next = line
              return false
            }
            if (pendingBytes > MAX_TRACKED_BYTES)
              return yield* Effect.fail(new ReadAcquisitionLimitError({ resource, maximumBytes: MAX_TRACKED_BYTES }))
            pending += text
          }
          if (newline !== -1) {
            if (!append(pending)) return false
            pending = ""
            pendingBytes = 0
            lineStart = sourcePosition
          }
          start = end
        }
        return true
      })
      let done = !(yield* consumeChunk(first))
      while (!done) {
        const chunk = yield* readChunk(64 * 1024)
        if (Option.isNone(chunk)) break
        yield* inspectChunk(chunk.value)
        done = !(yield* consumeChunk(chunk.value))
      }
      if (!done) {
        const tail = yield* decodeUtf8(resource, decoder)
        if (line >= offset) pending += tail
        if (pending) append(pending)
      }
      if (lines.length === 0 && offset !== 1) return yield* Effect.fail(new OffsetOutOfRangeError({ offset }))
      const reason = inspector.finish()
      if (reason) return yield* new ToolSafety.Denied({ reason })
      const chunked = representation === "line-chunks" || (representation !== "text-lines" &&
        lines.some((entry) => entry.text.length > MAX_LINE_LENGTH || Buffer.byteLength(entry.text, "utf-8") > pageBytes))
      const rendered = chunked ? lineChunks(lines, pageBytes) : lineText(lines)
      return attest(new TextPage({
        type: "text-page",
        content: rendered.content,
        ...(chunked ? { representation: "line-chunks" as const } : {}),
        mime: FSUtil.mimeType(real),
        offset,
        truncated: next !== undefined,
        ...(next === undefined ? {} : { next }),
      }), { representation: chunked ? "line-chunks" : "text-lines", ...rendered, more: next !== undefined })
    }),
  )
})

/**
 * Lossless source-line fragments. Each JSONL record is itself shorter than the normal line threshold, including
 * escaping and UTF-16 surrogate pairs. Its UTF-8 size also fits one budgeted source line, so the registry's managed
 * artifact can be read with ordinary offset/limit without generating a cascade of truncated recovery artifacts.
 * Concatenating each record's text reproduces the selected source bytes, including CRLF/LF and a final terminator.
 */
function lineChunks(lines: readonly { line: number; raw: string; sourceStart: number }[], maxBytes: number) {
  const records: string[] = []
  const units: ReadEvidence.Acquisition["units"][number][] = []
  let rendered = 0
  const append = (source: { line: number }, part: number, text: string, sourceStart: number) => {
    const record = JSON.stringify({ line: source.line, part, text })
    const sourceEnd = sourceStart + Buffer.byteLength(text, "utf-8")
    records.push(record)
    units.push({ start: rendered, end: rendered + record.length, sourceStart, sourceEnd, atomic: true })
    rendered += record.length + 1
    return sourceEnd
  }
  for (const source of lines) {
    let part = 1
    let text = ""
    let sourceStart = source.sourceStart
    const empty = JSON.stringify({ line: source.line, part, text })
    let length = empty.length
    let bytes = Buffer.byteLength(empty, "utf-8")
    for (const char of source.raw) {
      const encoded = JSON.stringify(char)
      const size = encoded.length - 2
      const byteSize = Buffer.byteLength(encoded, "utf-8") - 2
      if (length + size >= MAX_LINE_LENGTH || bytes + byteSize > maxBytes) {
        sourceStart = append(source, part, text, sourceStart)
        part++
        text = ""
        const empty = JSON.stringify({ line: source.line, part, text })
        length = empty.length
        bytes = Buffer.byteLength(empty, "utf-8")
      }
      text += char
      length += size
      bytes += byteSize
    }
    append(source, part, text, sourceStart)
  }
  return { content: records.join("\n"), units }
}

function lineText(lines: readonly { text: string; sourceStart: number }[]) {
  let start = 0
  return {
    content: lines.map((entry) => entry.text).join("\n"),
    units: lines.map((entry) => {
      const unit = {
        start, end: start + entry.text.length,
        sourceStart: entry.sourceStart, sourceEnd: entry.sourceStart + Buffer.byteLength(entry.text, "utf-8"),
        atomic: false,
      }
      start = unit.end + 1
      return unit
    }),
  }
}

function freezeAcquisition(input: ReadEvidence.Acquisition): ReadEvidence.Acquisition {
  return Object.freeze({
    ...input,
    source: Object.freeze({ ...input.source }),
    revision: Object.freeze({ ...input.revision }),
    requested: Object.freeze({ ...input.requested }),
    acquired: Object.freeze({
      ...input.acquired,
      ranges: Object.freeze(input.acquired.ranges.map((range) => Object.freeze({ ...range }))),
    }),
    units: Object.freeze(input.units.map((unit) => Object.freeze({ ...unit }))),
  })
}

export const list = Effect.fn("ReadTool.list")(function* (fs: FSUtil.Interface, input: string, page: PageInput = {}) {
  const real = input
  yield* verifyCanonical(fs, real, input)
  const before = yield* fs.pathIdentity(real)
  if (!before.isDirectory()) return yield* new PathKindError({ resource: input, expected: "a file or directory" })
  const items = yield* fs.readDirectoryEntries(real)
  const offset = page.offset ?? 1
  const limit = Math.min(page.limit ?? PAGE_LINES, PAGE_LINES)
  const entries = yield* Effect.forEach(
    items,
    (item) =>
      Effect.gen(function* () {
        const absolute = path.join(real, item.name)
        const target = yield* fs.realPath(absolute).pipe(Effect.catch(() => Effect.void))
        if (!target || !FSUtil.contains(real, target)) return
        const info = yield* fs.stat(target).pipe(Effect.catch(() => Effect.void))
        const type = info?.type === "Directory" ? "directory" : info?.type === "File" ? "file" : undefined
        if (!type) return
        return FileSystem.Entry.make({
          path: RelativePath.make(item.name + (type === "directory" ? path.sep : "")),
          type,
        })
      }),
    { concurrency: 16 },
  )
  yield* verifyCanonical(fs, real, input)
  const after = yield* fs.pathIdentity(real)
  if (!after.isDirectory() || !FSUtil.sameIdentity(before, after))
    return yield* new ReadEvidence.RevisionError({ resource: input, reason: "source" })
  const visible = entries
    .filter((item): item is FileSystem.Entry => item !== undefined)
    .sort((a, b) => (a.type === b.type ? a.path.localeCompare(b.path) : a.type === "directory" ? -1 : 1))
  const selected = visible.slice(offset - 1, offset - 1 + limit)
  const truncated = offset - 1 + selected.length < visible.length
  const result = new ListPage({ entries: selected, truncated, ...(truncated ? { next: offset + selected.length } : {}) })
  let start = 0
  observations.set(result, Object.freeze({ acquisition: freezeAcquisition({
    source: { canonical: real, resource: input, kind: "directory" },
    revision: {
      kind: "sha256",
      digest: createHash("sha256").update(JSON.stringify(visible.map((entry) => ({ path: entry.path, type: entry.type })))).digest("hex"),
    },
    representation: "directory-entries",
    requested: { offset, ...(page.limit === undefined ? {} : { limit: page.limit }) },
    acquired: { unit: "entries", ranges: visible.length ? [{ start: 0, end: visible.length }] : [], complete: true },
    content: ReadEvidence.directoryText(selected),
    units: selected.map((entry, index) => {
      const unit = {
        start, end: start + ReadEvidence.directoryText([entry]).length,
        sourceStart: offset - 1 + index, sourceEnd: offset + index, atomic: true,
      }
      start = unit.end + 1
      return unit
    }),
    more: truncated,
  }) }))
  return result
})

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const fs = yield* FSUtil.Service
    return Service.of({
      inspect: (path) => inspect(fs, path),
      read: (path, resource, page, limits, representation, expected) => read(fs, path, resource, page, limits, representation, expected),
      list: (path, page) => list(fs, path, page),
    })
  }),
)

export const node = makeLocationNode({ service: Service, layer, deps: [FSUtil.node] })
