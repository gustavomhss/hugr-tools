import { Schema } from "effect"

export class ToolFailure extends Schema.TaggedError<ToolFailure>()("ReadTool.Failure", {
  message: Schema.String,
}) {}

export interface ToolOutput {
  readonly content: ReadonlyArray<
    | { readonly type: "text"; readonly text: string }
    | { readonly type: "file"; readonly data: string; readonly mime: string; readonly name?: string }
  >
}
