import type { ExtensionAPI, ReadToolDetails } from "@earendil-works/pi-coding-agent"
import { Type } from "typebox"
import { createRead } from "../index.js"

const range = (maximum: number) => Type.Object({
  from: Type.Integer({ minimum: 1, maximum }),
  to: Type.Optional(Type.Integer({ minimum: 1, maximum })),
}, { additionalProperties: false })

const parameters = Type.Object({
  path: Type.Optional(Type.String({ description: "Path inside the workspace, relative to it or absolute." })),
  offset: Type.Optional(Type.Integer({ minimum: 1, description: "First line or directory entry, counted from 1." })),
  limit: Type.Optional(Type.Integer({ minimum: 1, description: "Maximum lines or directory entries to return. The workspace reader applies its output cap." })),
  select: Type.Optional(Type.Union([
    Type.Object({ symbol: Type.String({ minLength: 1 }) }, { additionalProperties: false }),
    Type.Object({ heading: Type.String() }, { additionalProperties: false }),
    Type.Object({ pointer: Type.String() }, { additionalProperties: false }),
    Type.Object({ outline: Type.Literal(true) }, { additionalProperties: false }),
    Type.Object({ since: Type.String() }, { additionalProperties: false }),
    Type.Object({ rows: range(10000) }, { additionalProperties: false }),
    Type.Object({ cells: Type.Object({
      sheet: Type.String({ minLength: 1, maxLength: 31 }),
      range: Type.String({ description: "1-based A1 range, such as A1:C20." }),
    }, { additionalProperties: false }) }, { additionalProperties: false }),
    Type.Object({ pages: range(100) }, { additionalProperties: false }),
    Type.Object({ log: Type.Object({ tail: Type.Integer({ minimum: 1, maximum: 2000 }) }, { additionalProperties: false }) }, { additionalProperties: false }),
    Type.Object({ git: Type.Object({
      revision: Type.String({ minLength: 1, maxLength: 256 }),
      path: Type.Optional(Type.String({ maxLength: 2048 })),
    }, { additionalProperties: false }) }, { additionalProperties: false }),
  ], { description: "One selection. Requires path and cannot be combined with offset." })),
  ref: Type.Optional(Type.String({ description: "Copy an exact continuation or recovery reference on its own." })),
}, { additionalProperties: false })

const outputSchema = Type.Union([
  Type.String(),
  Type.Object({ type: Type.Literal("image"), data: Type.String(), mimeType: Type.String(), note: Type.String() }),
])

export default function huGRRead(pi: ExtensionAPI) {
  let active: { cwd: string; sessionID: string; reader: ReturnType<typeof createRead> } | undefined

  pi.on("session_shutdown", async () => {
    const previous = active
    active = undefined
    await previous?.reader.dispose()
  })

  pi.registerTool({
    name: "read",
    label: "read",
    description: "Read files and directories inside the workspace. Use path with optional 1-based offset and limit for ordinary reads. Use a single select for a symbol, Markdown heading, JSON pointer, outline, previous baseline, CSV rows, spreadsheet cells, PDF pages, log tail, or Git revision. Copy ref alone to continue or recover a result.",
    promptSnippet: "Read files, directories, or selected content",
    promptGuidelines: ["Use read to examine workspace files instead of cat or sed."],
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    parameters,
    outputSchema,
    async execute(_callID, input, signal, _onUpdate, ctx) {
      const sessionID = ctx.sessionManager.getSessionId()
      const previous = active
      if (!active || active.cwd !== ctx.cwd || active.sessionID !== sessionID) {
        active = { cwd: ctx.cwd, sessionID, reader: createRead({ root: ctx.cwd }) }
      }
      const current = active
      if (previous !== current) await previous?.reader.dispose()
      const request = {
        ...input,
        ...(input.path?.startsWith("@") ? { path: input.path.slice(1) } : {}),
        ...(input.limit === undefined ? {} : { limit: Math.min(input.limit, 2_000) }),
      }
      const result = await current.reader.read(request, signal ? { signal } : undefined)
      const text = result.content.flatMap((part) => part.type === "text" ? [part.text] : []).join("\n")
      const image = result.content.find((part) => part.type === "image")
      const details: ReadToolDetails & { evidence?: unknown } = {
        ...(result.evidence === undefined ? {} : { evidence: result.evidence }),
        ...(image && ctx.model && !ctx.model.input.includes("image") ? { imageUnsupportedByModel: ctx.model.id } : {}),
      }
      return {
        content: result.content,
        structuredContent: image ? { ...image, note: text } : text,
        details,
      }
    },
  })
}
