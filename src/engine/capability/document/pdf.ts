import { Schema } from "effect"
import type { PDFDocument } from "pdf-lib"
import { SourceRead } from "./schema.js"
import { DocumentWork } from "./work.js"

export async function operate(supplied: unknown, bytes: readonly Uint8Array[]): Promise<DocumentWork.Success> {
  const input = Schema.decodeUnknownSync(SourceRead)(supplied)
  if (bytes.length !== 1 || !bytes[0]) throw DocumentWork.failure("unsupported_schema")
  const { PDFDocument } = await import("pdf-lib")
  const source = await PDFDocument.load(bytes[0], { updateMetadata: false })
  await requireBounded(source)
  const pageCount = source.getPageCount()
  if (input.outline || (input.requestedEnd ?? 0) > pageCount || input.pages?.some((page) => page > pageCount))
    return { status: "ok", files: [], metadata: { pageCount, pages: [], ocr: false }, incomplete: [] }
  const selected = input.pages ?? [1]
  if (new Set(selected).size !== selected.length) throw DocumentWork.failure("unsupported_schema")
  const { createEngine } = await import("clawpdf")
  const engine = await createEngine({ maxRenderPixels: DocumentWork.limits.pixels })
  try {
    const pdf = await engine.open(bytes[0])
    try {
      const files: typeof DocumentWork.File.Type[] = []
      let total = 0
      const pages = selected.map((page) => {
        const text = pdf.page(page).text()
        const data = new TextEncoder().encode(text)
        total += data.byteLength
        if (total > 4 * 1024 * 1024) throw DocumentWork.failure("quota_exceeded")
        files.push({ data, mime: "text/plain; charset=utf-8", metadata: { page } })
        return { page, noTextLayer: !text.trim(), chars: text.length }
      })
      return { status: "ok", files, metadata: { pageCount, pages, ocr: false },
        incomplete: pages.some((page) => page.noTextLayer)
          ? ["No extractable text on some pages; they may be scanned or blank. OCR was not performed."] : [],
      }
    } finally {
      pdf.destroy()
    }
  } finally {
    await engine.destroy()
  }
}

async function requireBounded(doc: PDFDocument) {
  const { PDFName, PDFDict } = await import("pdf-lib")
  // getForm() deletes XFA in pdf-lib 1.17.1. Inspect the raw dictionary before ANY form access.
  const form = doc.catalog.lookupMaybe(PDFName.of("AcroForm"), PDFDict)
  if (form?.has(PDFName.of("XFA"))) throw DocumentWork.failure()
  if (doc.isEncrypted) throw DocumentWork.failure()
  if (doc.getPageCount() < 1 || doc.getPageCount() > DocumentWork.limits.pages || doc.getForm().getFields().length > 100)
    throw DocumentWork.failure("quota_exceeded")
  doc.getPages().forEach((p) => {
    if (![p.getWidth(), p.getHeight()].every((n) => Number.isFinite(n) && n > 0 && n <= 14400)) throw DocumentWork.failure("quota_exceeded")
  })
}
