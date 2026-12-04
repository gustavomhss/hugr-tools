import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdtemp, mkdir, rename, rm, symlink, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { test } from "node:test"
import ExcelJS from "exceljs"
import { PDFDocument } from "pdf-lib"
import type { ReadResult } from "../src/index.js"
import { assertChanges } from "./changes.ts"

const readerModule = process.env.HUGR_READ_ENTRY
  ? pathToFileURL(path.resolve(process.env.HUGR_READ_ENTRY)).href
  : new URL("../dist/index.js", import.meta.url).href
const { createRead } = await import(readerModule) as typeof import("../src/index.js")

const text = (result: ReadResult) => result.content.flatMap((part) => part.type === "text" ? [part.text] : []).join("\n")

test("a workspace supports source selection, versioned comparisons, and bounded format reads", async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "hugr-read-engine-"))
  const workspace = path.join(directory, "project")
  await mkdir(workspace)
  const access = { allowed: true }
  const reader = createRead({ root: workspace, authorize: () => access.allowed })
  t.after(async () => {
    await reader.dispose()
    await rm(directory, { recursive: true, force: true })
  })

  const source = path.join(workspace, "sample.ts")
  await t.test("structure, revision replay, and permission revocation", async () => {
    await writeFile(source, "const unrelated = 77\nexport function target() {\n  return 19\n}\n")
    const selected = await reader.read({ path: "sample.ts", select: { symbol: "target" } })
    assert.match(text(selected), /return 19/)
    assert.doesNotMatch(text(selected), /unrelated/)
    const baseline = selected.evidence?.baseline?.id
    assert.ok(baseline)
    assert.equal(selected.evidence?.revision.kind, "sha256")

    await writeFile(source, "const unrelated = 77\nexport function target() {\n  return 20\n}\n")
    const changed = await reader.read({ path: "sample.ts", select: { since: baseline } })
    assertChanges(text(changed), "export function target() {\n  return 19\n}", "export function target() {\n  return 20\n}", "19", "20")
    assert.equal(changed.evidence?.representation, "changes")

    const first = await reader.read({ path: "sample.ts", limit: 1 })
    assert.match(text(first), /unrelated/)
    const reference = first.evidence?.next?.ref
    assert.ok(reference)
    assert.match(text(await reader.read({ ref: reference })), /function target/)
    access.allowed = false
    await assert.rejects(reader.read({ ref: reference }), /read-not-authorized/)
    access.allowed = true
    await writeFile(source, "export function target() { return 21 }\n")
    await assert.rejects(reader.read({ ref: reference }), /source changed|revision/i)
  })

  await t.test("CSV and log selections", async () => {
    await writeFile(path.join(workspace, "records.csv"), "id,label\n101,first\n202,second\n")
    const csv = await reader.read({ path: "records.csv", select: { rows: { from: 2, to: 2 } } })
    assert.match(text(csv), /second/)
    assert.doesNotMatch(text(csv), /first/)

    await writeFile(path.join(workspace, "events.log"), "old event\nnew event\n")
    assert.match(text(await reader.read({ path: "events.log", select: { log: { tail: 1 } } })), /new event/)
  })

  await t.test("PDF extraction", async () => {
    const pdf = await PDFDocument.create()
    pdf.addPage().drawText("First PDF page")
    pdf.addPage().drawText("Second PDF page")
    await writeFile(path.join(workspace, "pages.pdf"), await pdf.save())
    const extracted = await reader.read({ path: "pages.pdf", select: { pages: { from: 2, to: 2 } } })
    assert.match(text(extracted), /Second PDF page/)
    assert.doesNotMatch(text(extracted), /First PDF page/)
  })

  await t.test("spreadsheet formula and cache", async () => {
    const workbook = new ExcelJS.Workbook()
    const sheet = workbook.addWorksheet("Forecast")
    sheet.getCell("A1").value = { formula: "6*7", result: 42 }
    await workbook.xlsx.writeFile(path.join(workspace, "forecast.xlsx"))
    const spreadsheet = await reader.read({ path: "forecast.xlsx", select: { cells: { sheet: "Forecast", range: "A1:A1" } } })
    assert.match(text(spreadsheet), /6\*7/)
    assert.match(text(spreadsheet), /42/)
  })

  await t.test("immutable Git object extraction", async () => {
    await writeFile(source, "export function target() { return 21 }\n")
    const git = (...args: string[]) => execFileSync("git", args, { cwd: workspace, encoding: "utf8" }).trim()
    git("init", "-q")
    git("add", "sample.ts")
    git("-c", "user.name=HuGR CI", "-c", "user.email=ci@example.invalid", "commit", "-qm", "Read fixture")
    const revision = git("rev-parse", "HEAD")
    await writeFile(source, "export function target() { return 88 }\n")
    const historical = await reader.read({ path: ".", select: { git: { revision, path: "sample.ts" } } })
    assert.match(text(historical), /return 21/)
    assert.doesNotMatch(text(historical), /return 88/)
    assert.equal(historical.evidence?.git?.revision, revision)
  })

  await t.test("workspace and credential boundaries", async () => {
    await writeFile(path.join(directory, "external.txt"), "Outside workspace")
    await assert.rejects(reader.read({ path: "../external.txt" }), /outside-workspace/)
    await symlink(directory, path.join(workspace, "linked"), process.platform === "win32" ? "junction" : "dir")
    await assert.rejects(reader.read({ path: "linked/external.txt" }), /protected-read-path/)
    await writeFile(path.join(workspace, ".env"), "DEMO=not-a-real-secret")
    await assert.rejects(reader.read({ path: ".env" }), /protected-read-path/)
  })

})

test("an authorization-time path replacement cannot return an image from outside the workspace", async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "hugr-read-source-"))
  const root = path.join(directory, "workspace")
  const original = path.join(root, "images")
  const outside = path.join(directory, "outside")
  await mkdir(original, { recursive: true })
  await mkdir(outside)
  const image = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgYGAAAAAEAAH2FzhVAAAAAElFTkSuQmCC", "base64")
  await writeFile(path.join(original, "pixel.png"), image)
  await writeFile(path.join(outside, "pixel.png"), image)
  const state = { swap: false }
  const reader = createRead({ root, authorize: async () => {
    if (state.swap) {
      state.swap = false
      await rename(original, original + "-previous")
      await symlink(outside, original, process.platform === "win32" ? "junction" : "dir")
    }
    return true
  } })
  t.after(async () => {
    await reader.dispose()
    await rm(directory, { recursive: true, force: true })
  })
  assert.ok((await reader.read({ path: "images/pixel.png" })).content.some((part) => part.type === "image"))
  state.swap = true
  await assert.rejects(reader.read({ path: "images/pixel.png" }), /source identity|protected|outside|unable to read/i)
})
