export * as ToolTextProjection from "./text-projection.js"

import type { ToolOutput } from "../result.js"

/** Half-open UTF-16 intervals. A span proves a literal copy, never generated headings or omission markers. */
export interface Span {
  readonly sourceStart: number
  readonly sourceEnd: number
  readonly targetStart: number
  readonly targetEnd: number
}

export interface Projection {
  readonly text: string
  readonly spans: ReadonlyArray<Span>
}

interface Capture {
  readonly source: string
  readonly projection: Projection
}

const captures = new WeakMap<object, Capture>()

export const aggregate = (output: ToolOutput) =>
  output.content.flatMap((part) => part.type === "text" ? [part.text] : []).join("")

export const identity = (text: string): Projection => ({
  text,
  spans: text.length ? [{ sourceStart: 0, sourceEnd: text.length, targetStart: 0, targetEnd: text.length }] : [],
})

export const literal = (text: string): Projection => ({ text, spans: [] })

export function slice(projection: Projection, start: number, end = projection.text.length): Projection {
  const from = Math.max(0, Math.min(projection.text.length, start))
  const to = Math.max(from, Math.min(projection.text.length, end))
  return {
    text: projection.text.slice(from, to),
    spans: projection.spans.flatMap((span) => {
      const first = Math.max(from, span.targetStart)
      const last = Math.min(to, span.targetEnd)
      return last <= first ? [] : [{
        sourceStart: span.sourceStart + first - span.targetStart,
        sourceEnd: span.sourceStart + last - span.targetStart,
        targetStart: first - from,
        targetEnd: last - from,
      }]
    }),
  }
}

export function join(projections: ReadonlyArray<Projection>, separator = ""): Projection {
  const spans: Span[] = []
  let offset = 0
  for (const [index, projection] of projections.entries()) {
    if (index) offset += separator.length
    for (const span of projection.spans)
      spans.push({ ...span, targetStart: span.targetStart + offset, targetEnd: span.targetEnd + offset })
    offset += projection.text.length
  }
  return { text: projections.map((projection) => projection.text).join(separator), spans }
}

/** Host-only data attestation. Detached spans cannot later be changed by the producer. */
export function record(output: ToolOutput, source: string, projection: Projection): void {
  if (aggregate(output) !== projection.text) return
  let end = 0
  for (const span of projection.spans) {
    if (![span.sourceStart, span.sourceEnd, span.targetStart, span.targetEnd].every(Number.isSafeInteger)
      || span.sourceStart < 0 || span.sourceEnd > source.length || span.sourceEnd <= span.sourceStart
      || span.targetStart < end || span.targetEnd > projection.text.length || span.targetEnd <= span.targetStart
      || span.sourceEnd - span.sourceStart !== span.targetEnd - span.targetStart
      || source.slice(span.sourceStart, span.sourceEnd) !== projection.text.slice(span.targetStart, span.targetEnd)) return
    end = span.targetEnd
  }
  captures.set(output, Object.freeze({
    source,
    projection: Object.freeze({
      text: projection.text,
      spans: Object.freeze(projection.spans.map((span) => Object.freeze({ ...span }))),
    }),
  }))
}

/** Declines a carrier whose text changed outside an attested projection. */
export function capture(output: ToolOutput): Capture | undefined {
  const captured = captures.get(output)
  return captured?.projection.text === aggregate(output) ? captured : undefined
}

/** Validate against this invocation's original aggregate; repeated text is never located by substring search. */
export function inspect(output: ToolOutput, source: string): ReadonlyArray<Span> | undefined {
  if (aggregate(output) === source) return identity(source).spans
  const captured = capture(output)
  return captured?.source === source ? captured.projection.spans : undefined
}
