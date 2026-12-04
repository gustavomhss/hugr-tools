export * as ReadFormatDocument from "./read-format-document.js"

import { Effect, Schema } from "effect"
import { DocumentWork } from "../capability/document/work.js"
import { ReadFormats } from "./read-formats.js"
import type { ReadFormatSelect } from "./read-format-select.js"

const PageMetadata = Schema.Struct({
  pageCount: Schema.Number,
  pages: Schema.Array(Schema.Struct({ page: Schema.Number, noTextLayer: Schema.Boolean, chars: Schema.Number })),
})
const SheetMetadata = Schema.Struct({
  sheets: Schema.Array(Schema.Struct({ name: Schema.String, rows: Schema.Number, columns: Schema.Number })),
  sheet: Schema.String,
  range: Schema.Struct({ startRow: Schema.Number, endRow: Schema.Number, startColumn: Schema.Number, endColumn: Schema.Number }),
  dateSystem: Schema.String,
})

/** Reuses the bounded byte-only document worker; files, macros, formulas and network are never executed. */
export const read = Effect.fn("ReadFormatDocument.read")(function* (
  bytes: Uint8Array, format: "xlsx" | "pdf", selected?: ReadFormats.Select,
): Effect.fn.Return<ReadFormats.Content, ReadFormats.FormatError> {
  if (format === "pdf") {
    if (selected && !("pages" in selected) && !("outline" in selected))
      return yield* new ReadFormats.FormatError({ reason: "unsupported", detail: "PDF selections use select:{pages:{from:1,to:2}} or select:{outline:true}." })
    const range = selected && "pages" in selected ? selected.pages : { from: 1, to: 1 }
    if (range.to !== undefined && range.to < range.from)
      return yield* new ReadFormats.FormatError({ reason: "range", detail: "PDF page range must be increasing and 1-based." })
    const end = Math.min(range.to ?? range.from, range.from + 3)
    const work = yield* DocumentWork.run("pdf", { format: "localpdf", source: true,
      ...(selected && "outline" in selected ? { outline: true }
        : { pages: Array.from({ length: end - range.from + 1 }, (_, i) => i + range.from), requestedEnd: range.to }),
    }, [bytes]).pipe(Effect.mapError((error) => workerError("PDF", error.code)))
    const metadata = yield* Schema.decodeUnknownEffect(PageMetadata)(work.metadata).pipe(
      Effect.mapError(() => workerError("PDF", "outcome_unknown")),
    )
    if (range.from > metadata.pageCount || range.to !== undefined && range.to > metadata.pageCount)
      return yield* new ReadFormats.FormatError({ reason: "range", detail: "PDF page range exceeds " + metadata.pageCount + " pages." })
    if (selected && "outline" in selected)
      return {
        representation: "format-outline", content: JSON.stringify({ pages: metadata.pageCount, extraction: "text", ocr: false }),
        anchors: [], choices: [{ name: "Page 1", select: { pages: { from: 1 } } }],
        notice: "PDF page discovery; pages are 1-based. Use select.pages.from/to for a known range. Text extraction is not OCR or a page rendering.",
      }
    const lines: string[] = []
    const anchors: ReadFormats.Anchor[] = []
    let offset = 0
    for (const [index, page] of metadata.pages.entries()) {
      const file = work.files[index]
      if (!file) return yield* workerError("PDF", "outcome_unknown")
      const text = yield* ReadFormats.decode(file.data)
      const label = "Page " + page.page + (page.noTextLayer ? " — no extractable text; scanned or blank, OCR not performed" : " — extracted text")
      const block = label + "\n" + text
      anchors.push({ kind: "page", label: String(page.page), start: offset, end: offset + block.length })
      lines.push(block)
      offset += block.length + 2
    }
    const to = selected ? range.to ?? range.from : metadata.pageCount
    return {
      representation: "pdf-text", content: lines.join("\n\n"), anchors,
      notice: "PDF text extraction, pages " + range.from + "-" + end + " of " + metadata.pageCount +
        ". Layout is normalized; OCR was not performed." + (work.incomplete.length ? " " + work.incomplete.join(" ") : ""),
      ...(end < to ? { next: { pages: { from: end + 1, to } } } : {}),
    }
  }
  if (selected && !("cells" in selected) && !("outline" in selected))
    return yield* new ReadFormats.FormatError({ reason: "unsupported", detail: "XLSX selections use select:{cells:{sheet:\"Sheet1\",range:\"A1:C20\"}} or select:{outline:true}." })
  const cellSelection = selected && "cells" in selected ? selected.cells : undefined
  const range = cellSelection ? yield* Effect.try({
    try: () => cellRange(cellSelection.range),
    catch: (error) => {
      if (error instanceof ReadFormats.FormatError) return error
      throw error
    },
  }) : undefined
  const work = yield* DocumentWork.run("sheet", { format: "xlsx", source: true,
    ...(cellSelection ? { sheet: cellSelection.sheet, range } : {}),
    ...(selected && "outline" in selected ? { outline: true } : {}),
  }, [bytes]).pipe(Effect.mapError((error) => workerError("XLSX", error.code)))
  const metadata = yield* Schema.decodeUnknownEffect(SheetMetadata)(work.metadata).pipe(
    Effect.mapError(() => workerError("XLSX", "outcome_unknown")),
  )
  const choices = metadata.sheets.map((sheet) => ({
    name: sheet.name + " (" + sheet.rows + " rows, " + sheet.columns + " columns)",
    select: { cells: { sheet: sheet.name, range: "A1:" + column(Math.min(Math.max(1, sheet.columns), 5)) +
      Math.min(Math.max(1, sheet.rows), 20) } } satisfies ReadFormatSelect.Input,
  }))
  if (selected && "outline" in selected)
    return {
      representation: "format-outline", content: JSON.stringify({ sheets: metadata.sheets, calculation: "not-performed", dateSystem: metadata.dateSystem }),
      anchors: [], choices,
      notice: "XLSX sheet discovery; select a sheet name and bounded A1 rectangle. Formula caches are observations, never recalculated values.",
    }
  const file = work.files[0]
  if (!file) return yield* workerError("XLSX", "outcome_unknown")
  const content = yield* ReadFormats.decode(file.data)
  const width = metadata.range.endColumn - metadata.range.startColumn + 1
  const anchors: ReadFormats.Anchor[] = []
  let position = 0
  content.split("\n").forEach((line, index) => {
    const row = metadata.range.startRow + Math.floor(index / width)
    const col = metadata.range.startColumn + index % width
    anchors.push({ kind: "cell", label: metadata.sheet + "!" + column(col) + row, start: position, end: position + line.length })
    position += line.length + 1
  })
  return {
    representation: "sheet-cells", content, anchors,
    ...(cellSelection ? {} : { choices }),
    notice: "XLSX " + JSON.stringify(metadata.sheet) + " " + column(metadata.range.startColumn) + metadata.range.startRow +
      ":" + column(metadata.range.endColumn) + metadata.range.endRow +
      ". Normalized cells distinguish literal values, formulas and stored caches; calculation was not performed." +
      (cellSelection ? "" : " This is the first-sheet preview; use outline or an explicit cells range for other data."),
  }
})

export function cellRange(value: string) {
  const match = /^([A-Z]{1,3})([1-9][0-9]{0,4})(?::([A-Z]{1,3})([1-9][0-9]{0,4}))?$/.exec(value)
  if (!match) throw new ReadFormats.FormatError({ reason: "invalid", detail: "Use an A1 cell or rectangle, for example A1:C20, with a separately named sheet." })
  const number = (letters: string) => [...letters].reduce((result, letter) => result * 26 + letter.charCodeAt(0) - 64, 0)
  const range = { startColumn: number(match[1]!), startRow: Number(match[2]),
    endColumn: number(match[3] ?? match[1]!), endRow: Number(match[4] ?? match[2]) }
  if (range.endRow < range.startRow || range.endColumn < range.startColumn || range.endRow > 10000 ||
    range.endColumn > 256 || (range.endRow - range.startRow + 1) * (range.endColumn - range.startColumn + 1) > 10000)
    throw new ReadFormats.FormatError({ reason: "range", detail: "A cell rectangle must increase, contain at most 10,000 cells, and stay within row 10,000 and column IV." })
  return range
}

function column(value: number): string {
  return value <= 26 ? String.fromCharCode(64 + value)
    : column(Math.floor((value - 1) / 26)) + String.fromCharCode(65 + (value - 1) % 26)
}
function workerError(format: string, code: string) {
  return new ReadFormats.FormatError({ reason: code === "quota_exceeded" ? "limit" : "unsupported",
    detail: format + " extraction failed (" + code + "). " + (format === "PDF"
      ? "Supported PDFs have at most 100 pages; encrypted/XFA documents require conversion. Select a smaller page range if over budget."
      : "Supported XLSX workbooks have at most 20 sheets and 10,000 bounded cells; legacy XLS, macros and unsupported packages require conversion.") })
}
