export * as ReadSelect from "./read-select.js"

import { Schema } from "effect"
import { ReadFormatSelect } from "./read-format-select.js"

/** A closed, single-purpose selector. The read tool opts into strict input decoding. */
export const Structural = Schema.Union([
  Schema.Struct({ symbol: Schema.String.check(Schema.isMinLength(1)) }),
  Schema.Struct({ heading: Schema.String }),
  Schema.Struct({ pointer: Schema.String }),
  Schema.Struct({ outline: Schema.Literal(true) }),
])
export type Structural = typeof Structural.Type

export const Selection = Schema.Union([
  Schema.Struct({ symbol: Schema.String.check(Schema.isMinLength(1)) }),
  Schema.Struct({ heading: Schema.String }),
  Schema.Struct({ pointer: Schema.String }),
])
export type Selection = typeof Selection.Type

export const Input = Schema.Union([Structural, Schema.Struct({ since: Schema.String }), ReadFormatSelect.Input])
export type Input = typeof Input.Type

export const Scope = Schema.Struct({
  unit: Schema.Literal("utf16"),
  start: Schema.Number,
  end: Schema.Number,
})
export type Scope = typeof Scope.Type
