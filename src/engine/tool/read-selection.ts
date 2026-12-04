export * as ReadSelection from "./read-selection.js"

import { createScanner, parseTree } from "jsonc-parser"
import type { Node, ParseError } from "jsonc-parser"
import { Lexer, Tokenizer } from "marked"
import type { Token, TokensList } from "marked"

export interface Span {
  readonly start: number
  readonly end: number
}

export interface Candidate {
  readonly name: string
  readonly span: Span
  readonly line: number
  readonly depth: number
  readonly select?: { readonly heading: string } | { readonly pointer: string } | { readonly symbol: string }
}

export interface Failure {
  readonly kind: "error"
  readonly reason: "missing" | "invalid" | "limit"
  readonly message: string
}

export type Result =
  | (Candidate & { readonly kind: "selected" })
  | { readonly kind: "ambiguous"; readonly candidates: readonly Candidate[]; readonly total: number }
  | Failure

export type Outline =
  | { readonly kind: "outline"; readonly candidates: readonly Candidate[]; readonly total: number }
  | Failure


// jsonc-parser 3.3.1 publishes these scanner codes as ambient const enums, which
// cannot be imported as values with verbatimModuleSyntax. Keep the private names
// aligned with its public SyntaxKind/ScanError declarations; do not alter decoding.
// https://github.com/microsoft/node-jsonc-parser/blob/v3.3.1/src/main.ts
const ScanToken = {
  openBrace: 1,
  closeBrace: 2,
  openBracket: 3,
  closeBracket: 4,
  lineComment: 12,
  blockComment: 13,
  lineBreak: 14,
  trivia: 15,
  unknown: 16,
  eof: 17,
} as const
const NO_SCAN_ERROR = 0

const MAX_BYTES = 4 * 1024 * 1024
const MAX_DEPTH = 128
const MAX_TOKENS = 100_000
const MAX_CANDIDATES = 1_000
const MAX_NAME = 1_024

/** Pure selectors over one already-authorized, revision-bound acquisition. No filesystem or LSP access. */
export function select(text: string, selection: { readonly heading: string } | { readonly pointer: string }): Result {
  const bounded = sourceLimit(text)
  if (bounded) return bounded
  if ("heading" in selection) {
    const index = headings(text)
    if (index.kind === "error") return index
    const matches = index.candidates.filter((candidate) => candidate.name === selection.heading)
    if (!matches.length) return failure("missing",
      "Heading not found. Match the exact heading text, including inline markup, or request select: { outline: true }.")
    if (matches.length > 1) return { kind: "ambiguous", candidates: matches, total: matches.length }
    return { kind: "selected", ...matches[0]! }
  }

  const pointer = selection.pointer
  if (pointer.length > MAX_NAME) return failure("limit", "JSON Pointer exceeds the selection length limit. Use a path/line read.")
  if ((pointer !== "" && !pointer.startsWith("/")) || /~(?:[^01]|$)/.test(pointer)) {
    return failure("invalid", 'Use a JSON Pointer such as "/scripts"; encode "~" as "~0" and "/" as "~1".')
  }
  const parsed = json(text)
  if ("kind" in parsed) return parsed
  const lines = lineStarts(text)
  const tokens = pointer === "" ? [] : pointer.slice(1).split("/").map((token) => token.replace(/~1/g, "/").replace(/~0/g, "~"))
  let current = parsed
  for (const [position, token] of tokens.entries()) {
    if (current.type === "object") {
      const matches = (current.children ?? []).filter((property) => property.children?.[0]?.value === token)
        .flatMap((property) => property.children?.[1] ? [property.children[1]] : [])
      if (matches.length > 1) {
        if (matches.length > MAX_CANDIDATES) return failure("limit", "Too many duplicate members. Use a bounded path/line read.")
        const name = "/" + tokens.slice(0, position + 1).map(escapePointer).join("/")
        return {
          kind: "ambiguous",
          candidates: matches.map((node) => jsonCandidate(node, name, lines)),
          total: matches.length,
        }
      }
      if (!matches[0]) return missingPointer(pointer)
      current = matches[0]
      continue
    }
    if (current.type === "array") {
      // RFC 6901 array indexes have no leading zeroes; "-" denotes no existing element.
      if (!/^(?:0|[1-9][0-9]*)$/.test(token)) {
        return failure("invalid", "JSON Pointer array indexes must be nonnegative decimal integers without leading zeroes; '-' is not a readable element.")
      }
      const index = Number(token)
      const child = Number.isSafeInteger(index) ? current.children?.[index] : undefined
      if (!child) return missingPointer(pointer)
      current = child
      continue
    }
    return missingPointer(pointer)
  }
  return { kind: "selected", ...jsonCandidate(current, pointer, lines, { pointer }) }
}

export function outline(text: string, format: "markdown" | "json"): Outline {
  const bounded = sourceLimit(text)
  if (bounded) return bounded
  if (format === "markdown") return headings(text)
  const parsed = json(text)
  if ("kind" in parsed) return parsed
  const lines = lineStarts(text)
  const children = parsed.children ?? []
  if (children.length > MAX_CANDIDATES) return failure("limit",
    "The JSON root has more than 1000 entries. Select a known JSON Pointer directly or use a bounded path/line read.")
  const candidates = parsed.type === "object"
    ? children.flatMap((property) => {
      const key: unknown = property.children?.[0]?.value
      const value = property.children?.[1]
      if (typeof key !== "string" || !value) return []
      const pointer = "/" + escapePointer(key)
      return [jsonCandidate(value, pointer, lines, { pointer })]
    })
    : parsed.type === "array"
      ? children.map((node, index) => jsonCandidate(node, "/" + index, lines, { pointer: "/" + index }))
      : [jsonCandidate(parsed, "", lines, { pointer: "" })]
  if (candidates.some((candidate) => candidate.name.length > MAX_NAME)) return failure("limit",
    "A JSON member name exceeds the outline label limit. Use a bounded path/line read.")
  return { kind: "outline", candidates, total: candidates.length }
}

function jsonCandidate(node: Node, name: string, lines: readonly number[], select?: Candidate["select"]): Candidate {
  return {
    name: name || "(root)",
    span: { start: node.offset, end: node.offset + node.length },
    line: lineAt(lines, node.offset),
    depth: name === "" ? 0 : 1,
    ...(select ? { select } : {}),
  }
}

function missingPointer(pointer: string): Failure {
  return failure("missing", "JSON Pointer " + JSON.stringify(pointer) + " was not found. Request select: { outline: true } or use a path/line read.")
}

function escapePointer(token: string) {
  return token.replace(/~/g, "~0").replace(/\//g, "~1")
}

function json(text: string): Node | Failure {
  // A leading UTF-8 BOM is not JSON whitespace, but RFC 8259 permits parsers to ignore it.
  // Replacing it with one space preserves every node's source offset.
  const source = text.charCodeAt(0) === 0xfeff ? " " + text.slice(1) : text
  const scanner = createScanner(source, false)
  const nesting: number[] = []
  let tokens = 0
  for (let token = scanner.scan(); token !== ScanToken.eof; token = scanner.scan()) {
    if (scanner.getTokenError() !== NO_SCAN_ERROR || token === ScanToken.unknown ||
      token === ScanToken.lineComment || token === ScanToken.blockComment) {
      return failure("invalid", "Invalid JSON near character " + scanner.getTokenOffset() + ". JSON Pointer requires strict JSON; use a path/line read for other formats.")
    }
    if (token === ScanToken.openBrace || token === ScanToken.openBracket) nesting.push(token)
    if (token === ScanToken.closeBrace || token === ScanToken.closeBracket) {
      const expected = token === ScanToken.closeBrace ? ScanToken.openBrace : ScanToken.openBracket
      if (nesting.pop() !== expected) return failure("invalid", "Mismatched JSON delimiter. Fix the document or use a path/line read.")
    }
    if (token !== ScanToken.trivia && token !== ScanToken.lineBreak) tokens++
    if (nesting.length > MAX_DEPTH || tokens > MAX_TOKENS) return failure("limit",
      "JSON exceeds the 128-level/100000-token selection limit. Use a bounded path/line read.")
  }
  const errors: ParseError[] = []
  const tree = parseTree(source, errors, { disallowComments: true, allowTrailingComma: false, allowEmptyContent: false })
  if (!tree || errors.length) return failure("invalid",
    "Invalid JSON near character " + (errors[0]?.offset ?? 0) + ". Fix the document or use a path/line read.")
  return tree
}

function headings(text: string): Outline {
  const bom = text.charCodeAt(0) === 0xfeff ? 1 : 0
  const original = text.slice(bom)
  const normalized = original.replace(/\r\n?/g, "\n")
  const corrections: number[] = []
  for (const match of original.matchAll(/\r\n/g)) corrections.push(match.index - corrections.length + 1)
  const lines = lineStarts(text)
  if (lines.length > MAX_TOKENS) return failure("limit", "Markdown exceeds the 100000-line selection limit. Use a bounded path/line read.")
  const found: { name: string; start: number; depth: number }[] = []

  // Marked's block tokenizer distinguishes fences, HTML, list items, quotes and Setext headings.
  // Record offsets while the tokenizer still owns its suffix, rather than substring-searching
  // returned tokens (duplicate link definitions can be consumed without a returned token).
  class HeadingTokenizer extends Tokenizer {
    override heading(src: string) {
      const token = super.heading(src)
      if (token && lexer.nesting === 1) found.push({ name: token.text, start: normalized.length - src.length, depth: token.depth })
      return token
    }
    override lheading(src: string) {
      const token = super.lheading(src)
      if (token && lexer.nesting === 1) found.push({ name: token.text, start: normalized.length - src.length, depth: token.depth })
      return token
    }
  }

  class BlockLexer extends Lexer {
    nesting = 0
    limited = false
    override blockTokens(src: string, tokens?: Token[], lastParagraphClipped?: boolean): Token[]
    override blockTokens(src: string, tokens?: TokensList, lastParagraphClipped?: boolean): TokensList
    override blockTokens(src: string, tokens: Token[] = [], lastParagraphClipped = false): Token[] {
      if (this.nesting >= MAX_DEPTH) {
        this.limited = true
        return tokens
      }
      this.nesting++
      const result = super.blockTokens(src, tokens, lastParagraphClipped)
      this.nesting--
      return result
    }
  }

  const lexer = new BlockLexer({ gfm: true, pedantic: false, tokenizer: new HeadingTokenizer() })
  // Skip inline parsing: heading names intentionally retain their literal inline markup.
  lexer.blockTokens(normalized, lexer.tokens)
  if (lexer.limited || found.length > MAX_CANDIDATES || found.some((heading) => heading.name.length > MAX_NAME)) {
    return failure("limit", "Markdown exceeds the 128-level/1000-heading/1024-character-title selection limit. Use a bounded path/line read.")
  }
  const starts = found.map((heading) => heading.start + upperBound(corrections, heading.start) + bom)
  const candidates = found.map((heading, index): Candidate => {
    const next = found.findIndex((candidate, position) => position > index && candidate.depth <= heading.depth)
    return {
      name: heading.name,
      span: { start: starts[index]!, end: next === -1 ? text.length : starts[next]! },
      line: lineAt(lines, starts[index]!),
      depth: heading.depth,
      select: { heading: heading.name },
    }
  })
  return { kind: "outline", candidates, total: candidates.length }
}

function sourceLimit(text: string): Failure | undefined {
  if (Buffer.byteLength(text, "utf8") > MAX_BYTES) return failure("limit", "Structural selection supports sources up to 4 MiB. Use a bounded path/line read.")
}

function failure(reason: Failure["reason"], message: string): Failure {
  return { kind: "error", reason, message }
}

function lineStarts(text: string) {
  const result = [0]
  for (const match of text.matchAll(/\r\n|\r|\n/g)) result.push(match.index + match[0].length)
  return result
}

function lineAt(starts: readonly number[], position: number) {
  return upperBound(starts, position)
}

function upperBound(values: readonly number[], value: number) {
  let low = 0
  let high = values.length
  while (low < high) {
    const middle = (low + high) >>> 1
    if (values[middle]! <= value) low = middle + 1
    else high = middle
  }
  return low
}
