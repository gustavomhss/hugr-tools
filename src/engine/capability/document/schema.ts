import { Schema } from "effect"

export const strict = { parseOptions: { onExcessProperty: "error" as const } }
export const int = (min: number, max: number) => Schema.Number.check(Schema.isInt(), Schema.isBetween({ minimum: min, maximum: max }))
export const pages = Schema.Array(int(1, 100)).check(Schema.isMinLength(1), Schema.isMaxLength(100))

/** Private byte-worker request from the authorized filesystem reader; never an artifact capability. */
export const SourceRead = Schema.Struct({ format: Schema.Literal("localpdf"), source: Schema.Literal(true),
  pages: Schema.optional(pages), requestedEnd: Schema.optional(int(1, 100)),
  outline: Schema.optional(Schema.Literal(true)) }).annotate(strict)
