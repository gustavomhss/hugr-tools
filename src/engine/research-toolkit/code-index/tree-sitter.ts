import { readFile } from "node:fs/promises"
import { extname } from "node:path"
import { fileURLToPath } from "node:url"
import { Effect } from "effect"
import type { Language, Node, Query } from "web-tree-sitter"
import { lazy } from "../../util/lazy.js"

// Read uses Orchestra's tree-sitter declaration queries and literal slices over the captured source.
type Grammar = "typescript" | "tsx" | "python" | "go" | "rust"

const GRAMMARS: Readonly<Partial<Record<string, Grammar>>> = {
  ".ts": "typescript",
  ".mts": "typescript",
  ".cts": "typescript",
  ".tsx": "tsx",
  ".js": "tsx",
  ".jsx": "tsx",
  ".mjs": "tsx",
  ".cjs": "tsx",
  ".py": "python",
  ".pyi": "python",
  ".go": "go",
  ".rs": "rust",
}

export const grammar = (path: string) => GRAMMARS[extname(path).toLowerCase()]

const MAX_BYTES = 2 * 1024 * 1024
type Definition = {
  readonly name: string
  readonly qualified: string
  readonly start: number
  readonly end: number
  readonly startLine: number
  readonly container?: number
}
type Extract = {
  readonly definitions: readonly Definition[]
  readonly coverage: {
    readonly complete: boolean
    readonly reason?: "partial-parse" | "too-large" | "parser-unavailable"
  }
}

export const read = Effect.fn("CodeIndexTreeSitter.read")(function* (source: string, grammar: Grammar) {
  if (Buffer.byteLength(source) > MAX_BYTES)
    return { definitions: [], coverage: { complete: false, reason: "too-large" } } satisfies Extract
  const loaded = yield* Effect.promise(() => grammars().then(
    (value) => value,
    () => undefined,
  ))
  if (!loaded)
    return { definitions: [], coverage: { complete: false, reason: "parser-unavailable" } } satisfies Extract
  const entry = loaded[grammar]
  const tree = entry.parser.parse(source)
  if (!tree)
    return { definitions: [], coverage: { complete: false, reason: "partial-parse" } } satisfies Extract
  try {
    return {
      definitions: definitions(entry.tags, tree.rootNode, grammar),
      coverage: tree.rootNode.hasError ? { complete: false, reason: "partial-parse" } : { complete: true },
    } satisfies Extract
  } finally {
    tree.delete()
  }
})

const EXTRA = {
  script: `
(type_alias_declaration name: (type_identifier) @name) @definition.type
(enum_declaration name: (identifier) @name) @definition.enum
(internal_module name: (_) @name) @definition.namespace
(lexical_declaration (variable_declarator name: (identifier) @name) @definition.constant)
(variable_declaration (variable_declarator name: (identifier) @name) @definition.constant)
(public_field_definition name: (_) @name) @definition.property
(property_signature name: (_) @name) @definition.property
(method_definition name: (property_identifier) @name (#eq? @name "constructor")) @definition.method
`,
  python: `
(class_definition body: (block (expression_statement (assignment left: (identifier) @name) @definition.property)))
`,
  go: `
(source_file (const_declaration (const_spec name: (identifier) @name) @definition.constant))
(source_file (var_declaration (var_spec name: (identifier) @name) @definition.variable))
(field_declaration name: (field_identifier) @name) @definition.property
(method_elem name: (field_identifier) @name) @definition.method
`,
  rust: `
(field_declaration name: (field_identifier) @name) @definition.property
(function_signature_item name: (identifier) @name) @definition.method
(const_item name: (identifier) @name) @definition.constant
(static_item name: (identifier) @name) @definition.constant
`,
}

// A function-valued declarator is a definition anywhere. Other declarators must be at module or namespace scope.
const SCOPES = new Set(["program", "export_statement", "statement_block", "module"])

function definitions(query: Query, root: Node, grammar: Grammar) {
  const found = new Map<number, { node: Node; name: Node }>()
  for (const match of query.matches(root)) {
    const definition = match.captures.find((capture) => capture.name.startsWith("definition."))
    const name = match.captures.find((capture) => capture.name === "name")
    if (!definition || !name) continue
    if (definition.name === "definition.constant") {
      if (found.has(definition.node.id)) continue
      if ((grammar === "typescript" || grammar === "tsx") && !constantInScope(definition.node)) continue
    }
    found.set(definition.node.id, { node: definition.node, name: name.node })
  }
  const ordered = [...found.values()].toSorted((a, b) => a.node.startIndex - b.node.startIndex || b.node.endIndex - a.node.endIndex)
  const index = new Map(ordered.map((item, position) => [item.node.id, position]))
  const result: Definition[] = []
  for (const item of ordered) {
    const container = enclosing(item.node, index)
    const parent = container === undefined ? undefined : result[container]
    result.push({
      name: item.name.text,
      qualified: parent ? parent.qualified + "." + item.name.text : item.name.text,
      ...literalSpan(item.node),
      ...(container === undefined ? {} : { container }),
    })
  }
  return result
}

// The innermost definition whose node is an ancestor; ancestors start earlier, so they are already in the result.
function enclosing(node: Node, index: Map<number, number>) {
  for (let parent = node.parent; parent; parent = parent.parent) {
    const position = index.get(parent.id)
    if (position !== undefined) return position
  }
  return undefined
}

function constantInScope(declarator: Node) {
  const value = declarator.childForFieldName("value")?.type
  if (value === "arrow_function" || value === "function_expression") return true
  const declaration = declarator.parent
  const scope = declaration?.parent
  if (!scope || !SCOPES.has(scope.type)) return false
  return scope.type !== "statement_block" || scope.parent?.type === "internal_module"
}

// A multi-binding declaration selects its own declarator. Include keywords/decorators only when they belong
// to this whole declaration, so "const a = 1, b = 2" never silently returns b when selecting a.
function literalSpan(node: Node) {
  const declaration = node.type === "variable_declarator" && node.parent?.namedChildCount === 1 ? node.parent : node
  const outer = ["export_statement", "decorated_definition"].includes(declaration.parent?.type ?? "")
    ? declaration.parent! : declaration
  return {
    start: outer.startIndex,
    end: outer.endIndex,
    startLine: outer.startPosition.row + 1,
  }
}

const asset = (name: string) => new URL(import.meta.resolve("#read-grammar/" + name))

const grammars = lazy(async () => {
  const { Parser, Language, Query } = await import("web-tree-sitter")
  const runtime = fileURLToPath(import.meta.resolve("web-tree-sitter/tree-sitter.wasm"))
  await Parser.init({ locateFile: () => runtime })
  const [typescript, tsx, python, go, rust] = await Promise.all([
    "typescript/language.wasm", "typescript/tsx.wasm", "python/language.wasm", "go/language.wasm", "rust/language.wasm",
  ].map(async (file) => Language.load(await readFile(asset(file)))))
  const [typescriptTags, javascriptTags, pythonTags, goTags, rustTags] = await Promise.all([
    "typescript", "javascript", "python", "go", "rust",
  ].map((name) => readFile(asset(name + "/tags.scm"), "utf8")))
  const entry = (language: Language, tags: string) => {
    const parser = new Parser()
    parser.setLanguage(language)
    return { parser, tags: new Query(language, tags) }
  }
  const scriptTags = [typescriptTags, javascriptTags, EXTRA.script].join("\n")
  return {
    typescript: entry(typescript!, scriptTags),
    tsx: entry(tsx!, scriptTags),
    python: entry(python!, [pythonTags, EXTRA.python].join("\n")),
    go: entry(go!, [goTags, EXTRA.go].join("\n")),
    rust: entry(rust!, [rustTags, EXTRA.rust].join("\n")),
  }
})
