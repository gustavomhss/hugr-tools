# HuGR Tools

HuGR Tools provides native tools for agent harnesses. HuGR Read is the first tool. The Pi extension registers it as the built-in `read` replacement.

## Try Read in Pi

Use Node.js 22.19 or later and Git. From a checkout of this repository:

```sh
npm ci --ignore-scripts
npm run build
tools="$(pwd)"
cd /path/to/your/workspace
"$tools/node_modules/.bin/pi" -e "$tools/dist/pi/index.js"
```

Pi uses your normal model configuration. For a local preview, download the `hugr-read-installable` artifact from a passing [Read package run](https://github.com/gustavomhss/hugr-tools/actions/workflows/read.yml), extract the tarball, and install it in a directory of your choice.

```sh
tools="$PWD/hugr-read-preview"
npm install --prefix "$tools" /path/to/humanguardrail-tools-0.1.0-dev.0.tgz
cd /path/to/your/workspace
pi -e "$tools/node_modules/@humanguardrail/tools/dist/pi/index.js"
```

## Use it

| Task | Tool input |
| --- | --- |
| Read the first 20 lines | `{"path":"src/main.ts","limit":20}` |
| Read a known symbol | `{"path":"src/main.ts","select":{"symbol":"start"}}` |
| Find an exact Markdown section | `{"path":"README.md","select":{"heading":"Use it"}}` |
| Compare the scope captured by a prior read | `{"path":"src/main.ts","select":{"since":"<baseline ID from the earlier response>"}}` |
| Continue from a result | `{"ref":"<reference from the response>"}` |

For a quick demo, open a TypeScript file by symbol, edit the function, then ask Pi to compare it with the baseline from the earlier read. Keep those calls in the same session. The result records the source revision and which ranges the tool returned.

Read also supports JSON Pointer, one-level directory listings, CSV/TSV rows, XLSX cells, PDF text pages, log tails, immutable local Git objects and supported image attachments. PDF reads extract text from the text layer. Spreadsheet formulas and existing cached results are reported separately. The symbol parser covers JavaScript, TypeScript, Python, Go and Rust.

## Library API

```js
import { createRead } from "@humanguardrail/tools"

const reader = createRead({ root: process.cwd() })
try {
  const result = await reader.read({ path: "README.md", limit: 12 })
  console.log(result.content)
} finally {
  await reader.dispose()
}
```

Create one reader per workspace session. The workspace root bounds access. Hosts can narrow it further with `authorize`. Access is checked again on continuation and comparison. References expire and are kept in the active reader. The read call accepts an abort signal.

## Build and verification

`npm pack` compiles the library and Pi extension. GitHub Actions installs the resulting tarball in a clean consumer on Linux, Windows, and both Apple silicon and Intel macOS. The tests exercise Read through the library and through an actual Pi session with a local scripted model.

The implementation is derived from [HuGR Orchestra at `ac4f726cc3e2`](https://github.com/gustavomhss/hugr-orchestra/tree/ac4f726cc3e2157615347f20d0c49b3b79126645). Read-specific algorithms were carried over with the MIT notices. The standalone host supplies workspace permission checks, in-memory references, local Git execution, and document workers. See [grammar provenance](src/engine/research-toolkit/wasm/ORIGINS.md) for the WASM assets.
