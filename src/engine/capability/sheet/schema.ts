import { Schema } from "effect"
import { int, strict } from "../document/schema.js"

export const name = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(31), Schema.isPattern(/^[^\\/*?:\[\]\u0000-\u001f]+(?![\s\S])/))
export const Range = Schema.Struct({ startRow: int(1, 10000), endRow: int(1, 10000),
  startColumn: int(1, 256), endColumn: int(1, 256) }).annotate(strict)

/** Private byte-worker request from the authorized filesystem reader; never an artifact capability. */
export const SourceRead = Schema.Struct({ format: Schema.Literal("xlsx"), source: Schema.Literal(true),
  sheet: Schema.optional(name), range: Schema.optional(Range),
  outline: Schema.optional(Schema.Literal(true)) }).annotate(strict)
