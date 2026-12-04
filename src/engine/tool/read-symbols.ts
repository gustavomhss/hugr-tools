export * as ReadSymbols from "./read-symbols.js"

import { Context, Effect, Layer } from "effect"
import { makeLocationNode } from "../effect/app-node.js"
import type { ReadSelection } from "./read-selection.js"

export type Candidate = ReadSelection.Candidate & { readonly shortName: string }
export type Result = {
  readonly candidates: readonly Candidate[]
  readonly complete: boolean
  readonly reason?: string
  readonly basis: "lsp" | "tree-sitter"
}
export interface Interface {
  readonly inspect: (path: string, text: string) => Effect.Effect<Result>
}
export class Service extends Context.Service<Service, Interface>()("@orchestra/ReadSymbols") {}

const MAX_SYMBOLS = 4096
const MAX_DEPTH = 64

/** Called only after source authorization and one bounded UTF-8 capture. */
export const inspect = Effect.fn("ReadSymbols.inspect")(function* (path: string, text: string): Effect.fn.Return<Result> {
  const treeSitter = yield* Effect.promise(() => import("../research-toolkit/code-index/tree-sitter.js"))
  const grammar = treeSitter.grammar(path)
  if (!grammar) return {
    candidates: [], complete: false, basis: "tree-sitter", reason: "unsupported-language",
  }
  const parsed = yield* treeSitter.read(text, grammar)
  const depths: number[] = []
  const selected = parsed.definitions.slice(0, MAX_SYMBOLS)
  const candidates = selected.flatMap((item, index): Candidate[] => {
    const depth = item.container === undefined ? 0 : (depths[item.container] ?? MAX_DEPTH) + 1
    depths[index] = depth
    if (!validSpan(text, item.start, item.end) || depth > MAX_DEPTH ||
      item.qualified.length > 2048 || !item.name.length || item.name.length > 512) return []
    return [{
      name: item.qualified,
      shortName: item.name,
      span: { start: item.start, end: item.end },
      line: item.startLine,
      depth,
      select: { symbol: item.qualified },
    }]
  })
  const complete = parsed.coverage.complete && parsed.definitions.length <= MAX_SYMBOLS && candidates.length === selected.length
  return {
    candidates,
    complete,
    basis: "tree-sitter",
    ...(!complete ? { reason: parsed.coverage.reason ?? "symbol-limit" } : {}),
  }
})

const layer = Layer.succeed(Service, Service.of({ inspect }))
export const node = makeLocationNode({ service: Service, layer, deps: [] })

function validSpan(text: string, start: number, end: number) {
  return Number.isSafeInteger(start) && Number.isSafeInteger(end) && start >= 0 && end > start && end <= text.length &&
    boundary(text, start) && boundary(text, end)
}

function boundary(text: string, index: number) {
  return !(index > 0 && index < text.length &&
    text.charCodeAt(index - 1) >= 0xd800 && text.charCodeAt(index - 1) <= 0xdbff &&
    text.charCodeAt(index) >= 0xdc00 && text.charCodeAt(index) <= 0xdfff)
}
