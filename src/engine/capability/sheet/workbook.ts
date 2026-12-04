import { Option, Schema } from "effect"
import type { Cell, CellFormulaValue, CellValue, Workbook, Worksheet } from "exceljs"
import { DocumentWork } from "../document/work.js"
import { formula } from "./formula.js"
import { Range, SourceRead } from "./schema.js"
import { requirePackage, number } from "./zip.js"
import type { CellEvidence, Evidence, SheetEvidence } from "./zip.js"

export async function operate(supplied: unknown, bytes: readonly Uint8Array[]): Promise<DocumentWork.Success> {
  const input = Schema.decodeUnknownSync(SourceRead)(supplied)
  if (bytes.length !== 1 || !bytes[0]) throw DocumentWork.failure("unsupported_schema")
  const evidence = await requirePackage(bytes[0], false)
  const { default: excel } = await import("exceljs")
  const workbook = new excel.Workbook()
  await workbook.xlsx.load(new Uint8Array(bytes[0]).buffer)
  restoreRawCaches(workbook, evidence)
  requireBounded(workbook)
  normalizeStoredNumbers(workbook, evidence)
  const sheet = input.sheet ? workbook.getWorksheet(input.sheet) : workbook.worksheets[0]
  if (!sheet) throw DocumentWork.failure("unsupported_schema")
  const range = requireRange(input.range ?? {
    startRow: 1, startColumn: 1, endRow: Math.min(Math.max(1, sheet.rowCount), 20),
    endColumn: Math.min(Math.max(1, sheet.columnCount), 5),
  })
  const cells = input.outline ? [] : rangeCells(sheet, range, evidence.sheets.get(sheet.name))
  const data = new TextEncoder().encode(cells.map((cell) => JSON.stringify(cell)).join("\n"))
  if (data.byteLength > 4 * 1024 * 1024) throw DocumentWork.failure("quota_exceeded")
  return { status: "ok", files: input.outline ? [] : [{ data, mime: "application/x-ndjson", metadata: {} }],
    metadata: { sheets: workbook.worksheets.map((s) => ({ name: s.name, rows: s.rowCount, columns: s.columnCount })),
      sheet: sheet.name, range, dateSystem: workbook.properties.date1904 ? "1904" : "1900",
      calculation: "not-performed" },
    incomplete: hasFormulas(workbook) ? ["Formula results are stored caches; calculation was not performed."] : [],
  }
}

function requireRange(range: typeof Range.Type) {
  if (range.endRow < range.startRow || range.endColumn < range.startColumn ||
    (range.endRow - range.startRow + 1) * (range.endColumn - range.startColumn + 1) > DocumentWork.limits.cells)
    throw DocumentWork.failure("quota_exceeded")
  return range
}

function requireBounded(workbook: Workbook) {
  if (!workbook.worksheets.length || workbook.worksheets.length > DocumentWork.limits.sheets ||
    workbook.worksheets.reduce((n, sheet) => n + sheet.rowCount * sheet.columnCount, 0) > DocumentWork.limits.cells ||
    workbook.definedNames.model.length > 100) throw DocumentWork.failure("quota_exceeded")
  workbook.eachSheet((sheet) => {
    if (sheet.rowCount > 10000 || sheet.columnCount > 256) throw DocumentWork.failure("quota_exceeded")
    requireFinite(sheet.pageSetup)
    requireFinite(sheet.properties)
    Array.from({ length: sheet.columns?.length ?? 0 }, (_, i) => sheet.getColumn(i + 1)).forEach((column) => {
      requireFinite(column.width)
      requireFinite(column.style)
    })
    sheet.eachRow({ includeEmpty: true }, (row) => {
      requireFinite(row.height)
      requireFinite(row.outlineLevel)
      requireFinite(row.model?.style)
      row.eachCell({ includeEmpty: true }, (cell) => { requireFinite(cell.value); requireFinite(cell.result); requireFinite(cell.style) })
    })
  })
  requireFinite(workbook.created)
  requireFinite(workbook.modified)
  requireFinite(workbook.lastPrinted)
}
function hasFormulas(workbook: Workbook) {
  return workbook.worksheets.some((sheet) => {
    const found = { value: false }
    sheet.eachRow((row) => row.eachCell((cell) => { if (cell.formula) found.value = true }))
    return found.value
  })
}
function display(value: CellValue | undefined): string {
  requireFinite(value)
  if (value === undefined || value === null) return ""
  if (value instanceof Date) return value.toISOString()
  if (typeof value !== "object") return String(value)
  if ("richText" in value) return value.richText.map((t) => t.text).join("")
  if ("error" in value) return value.error
  if ("text" in value) return value.text
  throw DocumentWork.failure("unsupported_schema")
}
function projection(cell: Cell, evidence?: SheetEvidence): Schema.Json {
  const cache = formulaCache(cell, evidence)
  const raw = evidence?.cells.get(cell.address)
  return cell.formula ? { address: cell.address, kind: "formula", formula: cell.formula, cached: display(cache.value),
    cachePresent: cache.present, cacheType: raw?.type ?? typeof cache.value, formulaType: raw?.formula?.type ?? "normal",
    formulaRange: raw?.formula?.ref ?? null, calculation: "not-performed" }
    : { address: cell.address, kind: "literal", value: display(cell.value), valueType: cell.value instanceof Date ? "date" : typeof cell.value,
      numberFormat: cell.numFmt ?? "General", datePresentation: evidence?.datePresentation.get(cell.address) ?? null }
}
function rangeCells(sheet: Worksheet, range: typeof Range.Type, evidence?: SheetEvidence) {
  return Array.from({ length: range.endRow - range.startRow + 1 }, (_, i) =>
    Array.from({ length: range.endColumn - range.startColumn + 1 }, (_, j) => projection(sheet.getCell(i + range.startRow, j + range.startColumn), evidence))).flat()
}

function requireFinite(value: unknown): void {
  if (typeof value === "number" && !Number.isFinite(value) || value instanceof Date && !Number.isFinite(value.getTime()))
    throw DocumentWork.failure("unsupported_schema")
  if (value === null || typeof value !== "object" || value instanceof Date) return
  Object.values(value).forEach(requireFinite)
}

function normalizeStoredNumbers(workbook: Workbook, evidence: Evidence) {
  if (!!workbook.properties.date1904 !== evidence.date1904) throw DocumentWork.failure("unsupported_schema")
  workbook.eachSheet((sheet) => {
    // ExcelJS reads an absent firstPageNumber as 1, then writes it as an explicit numbering override.
    if ("useFirstPageNumber" in sheet.pageSetup && sheet.pageSetup.useFirstPageNumber === false)
      delete sheet.pageSetup.firstPageNumber
    const raw = evidence.sheets.get(sheet.name)
    if (!raw) throw DocumentWork.failure("unsupported_schema")
    raw.cells.forEach((stored, address) => {
      const cell = sheet.getCell(address)
      if (stored.formula?.expanded && formula(cell.formula).join("") !== stored.formula.expanded) throw DocumentWork.failure("unsupported_schema")
      if (cell.value instanceof Date) {
        if (stored.type !== "n" || !stored.valuePresent) throw DocumentWork.failure("unsupported_schema")
        const presentation = new Date(Math.round((number(stored.value) - 25569 + (evidence.date1904 ? 1462 : 0)) * 86400000))
        requireFinite(presentation)
        raw.datePresentation.set(address, presentation.toISOString())
        cell.value = number(stored.value)
      }
    })
  })
}

function formulaCache(cell: Cell, evidence?: SheetEvidence): { present: boolean; value: CellValue | undefined } {
  const raw = evidence?.cells.get(cell.address)
  if (!raw?.formula) return { present: cell.result !== undefined, value: cell.result }
  return rawCache(raw)
}

/** Restore original cache type before inspecting ExcelJS's date-coerced model, including invalid Date artifacts. */
function restoreRawCaches(workbook: Workbook, evidence: Evidence) {
  // OOXML true and 1 are equivalent. ExcelJS 4.4.0 only recognizes 1 while decoding.
  workbook.properties.date1904 = evidence.date1904
  workbook.eachSheet((sheet) => {
    const raw = evidence.sheets.get(sheet.name)
    if (!raw) throw DocumentWork.failure("unsupported_schema")
    raw.cells.forEach((stored, address) => {
      if (!stored.formula) return
      const cell = sheet.getCell(address)
      const value = cell.value
      if (value === null || typeof value !== "object" || !("formula" in value || "sharedFormula" in value))
        throw DocumentWork.failure("unsupported_schema")
      const cache = rawCache(stored)
      // A genuine numeric date overflow is damaged input, not one of the spurious nonnumeric Date conversions.
      if (stored.type === "n" && cell.result instanceof Date) requireFinite(cell.result)
      cell.value = { ...value, result: cache.value }
    })
  })
}

function rawCache(raw: CellEvidence): { present: boolean; value: CellFormulaValue["result"] } {
  if (!raw.valuePresent) return { present: false, value: undefined }
  if (raw.type === "str") return { present: true, value: raw.value }
  if (raw.type === "b") return { present: true, value: raw.value === "1" }
  if (raw.type === "n") return { present: true, value: number(raw.value) }
  if (raw.type === "e") {
    const error = Schema.decodeUnknownOption(Schema.Literals(["#N/A", "#REF!", "#NAME?", "#DIV/0!", "#NULL!", "#VALUE!", "#NUM!"]))(raw.value)
    if (Option.isNone(error)) throw DocumentWork.failure("unsupported_schema")
    return { present: true, value: { error: error.value } }
  }
  throw DocumentWork.failure("unsupported_schema")
}
