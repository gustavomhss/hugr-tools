import assert from "node:assert/strict"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { fauxAssistantMessage, fauxProvider, fauxToolCall, getCurrentTools, type Message } from "@earendil-works/pi-ai"
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent"
import { assertChanges } from "./changes.ts"

const extensionPath = process.env.HUGR_PI_EXTENSION_PATH ?? fileURLToPath(new URL("../dist/pi/index.js", import.meta.url))

function result(messages: readonly Message[], id: string) {
  const message = messages.find((entry) => entry.role === "toolResult" && entry.toolCallId === id)
  assert.ok(message?.role === "toolResult", `Pi did not settle ${id}`)
  assert.equal(message.toolName, "read")
  return {
    message,
    text: message.content.flatMap((part) => part.type === "text" ? [part.text] : []).join("\n"),
  }
}

test("Pi runs the HuGR extension through its native read slot", { timeout: 30_000 }, async (context) => {
  const scratch = await mkdtemp(join(tmpdir(), "hugr-read-pi-"))
  context.after(() => rm(scratch, { recursive: true, force: true }))
  const cwd = join(scratch, "workspace")
  const agentDir = join(scratch, "agent")
  await Promise.all([mkdir(cwd), mkdir(agentDir)])
  const guide = join(cwd, "guide.md")
  await Promise.all([
    writeFile(guide, "# Intro\nIntroduction-only text\n\n# Usage\nRead this before value.\n\n# Next\nOut-of-scope heading text.\n"),
    writeFile(join(scratch, "outside.md"), "Outside-workspace sentinel"),
    writeFile(join(cwd, "pixel.png"), Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgYGAAAAAEAAH2FzhVAAAAAElFTkSuQmCC", "base64")),
  ])

  const scripted = fauxProvider({ models: [{ id: "hugr-read-fixture", input: ["text", "image"] }] })
  scripted.setResponses([
    (request) => {
      const reads = getCurrentTools(request.messages).filter((tool) => tool.name === "read")
      assert.equal(reads.length, 1)
      assert.match(JSON.stringify(reads[0]?.parameters), /"select"/)
      assert.match(JSON.stringify(reads[0]?.parameters), /"ref"/)
      return fauxAssistantMessage([
        fauxToolCall("read", { path: "@guide.md", offset: 2, limit: 1 }, { id: "literal" }),
        fauxToolCall("read", { path: "guide.md", select: { heading: "Usage" } }, { id: "heading" }),
        fauxToolCall("read", { path: "../outside.md" }, { id: "denied" }),
        fauxToolCall("read", { path: "pixel.png" }, { id: "image" }),
      ], { stopReason: "toolUse" })
    },
    async (request) => {
      const literal = result(request.messages, "literal")
      assert.equal(literal.message.isError, false, literal.text)
      assert.match(literal.text, /Introduction-only text/)
      assert.doesNotMatch(literal.text, /Read this before value/)
      const heading = result(request.messages, "heading")
      assert.equal(heading.message.isError, false, heading.text)
      assert.match(heading.text, /Read this before value/)
      assert.doesNotMatch(heading.text, /Out-of-scope heading text/)
      const denied = result(request.messages, "denied")
      assert.equal(denied.message.isError, true)
      assert.doesNotMatch(denied.text, /Outside-workspace sentinel/)
      const image = result(request.messages, "image")
      assert.equal(image.message.isError, false, image.text)
      assert.ok(image.message.content.some((item) => item.type === "image" && item.mimeType === "image/png" && item.data.length > 0))

      const baseline = heading.text.match(/readbase_[\w-]+/)?.[0]
      assert.ok(baseline, "Expected a baseline from the original heading read")
      await writeFile(guide, "# Intro\nIntroduction-only text\n\n# Usage\nRead this after value.\n\n# Next\nDifferent out-of-scope text.\n")
      return fauxAssistantMessage(fauxToolCall("read", { path: "guide.md", select: { since: baseline } }, { id: "compare" }), { stopReason: "toolUse" })
    },
    (request) => {
      const comparison = result(request.messages, "compare")
      assert.equal(comparison.message.isError, false, comparison.text)
      assertChanges(comparison.text, "# Usage\nRead this before value.\n\n", "# Usage\nRead this after value.\n\n", "before", "after")
      assert.doesNotMatch(comparison.text, /Different out-of-scope text/)
      return fauxAssistantMessage("Native Read verified.")
    },
  ])

  const settingsManager = SettingsManager.inMemory({ retry: { enabled: false } })
  const modelRuntime = await ModelRuntime.create({
    authPath: join(agentDir, "auth.json"),
    modelsPath: null,
    modelsStorePath: join(agentDir, "models-cache.json"),
    refreshOnCreate: false,
  })
  modelRuntime.registerNativeProvider(scripted.provider)
  const resourceLoader = new DefaultResourceLoader({
    cwd,
    agentDir,
    settingsManager,
    additionalExtensionPaths: [extensionPath],
    disabledBuiltinExtensions: ["mcp", "codemode", "tool-search"],
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
  })
  await resourceLoader.reload()
  const { session, extensionsResult } = await createAgentSession({
    cwd,
    agentDir,
    modelRuntime,
    resourceLoader,
    model: scripted.getModel(),
    sessionManager: SessionManager.inMemory(cwd),
    settingsManager,
    tools: ["read"],
  })
  try {
    assert.deepEqual(extensionsResult.errors, [])
    assert.deepEqual(session.getActiveToolNames(), ["read"])
    await session.prompt("Inspect the workspace with read.")
    const reply = session.getLastAssistantText()
    const terminal = session.messages.filter((entry) => entry.role === "assistant").at(-1)
    const expected = "Native Read verified."
    if (reply !== expected || terminal?.stopReason !== "stop") {
      const observed = session.messages.flatMap((entry) => {
        if (entry.role === "assistant" && entry.errorMessage) return [`Assistant: ${entry.errorMessage.slice(0, 1_000)}`]
        if (entry.role !== "toolResult" || !entry.isError) return []
        const detail = entry.content.flatMap((part) => part.type === "text" ? [part.text] : []).join(" ")
        return [`${entry.toolName}:${entry.toolCallId}: ${detail.slice(0, 1_000)}`]
      })
      assert.fail([
        `Expected ${JSON.stringify(expected)} with stop. Got ${JSON.stringify(reply)} with ${terminal?.stopReason ?? "no assistant"}.`,
        `Scripted provider calls: ${scripted.state.callCount}.`,
        ...observed,
      ].join("\n"))
    }
    assert.equal(scripted.state.callCount, 3)
    assert.equal(scripted.getPendingResponseCount(), 0)
  } finally {
    session.dispose()
  }
})
