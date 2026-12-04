import assert from "node:assert/strict"

export function assertChanges(text: string, before: string, after: string, removed: string, inserted: string) {
  const body = text.slice(text.indexOf("\n") + 1)
  const receipt = JSON.parse(body) as {
    unit: string
    unchanged: boolean
    beforeLength: number
    afterLength: number
    patches: { start: number; end: number; text: string; removed: string }[]
  }
  assert.equal(receipt.unit, "utf16")
  assert.equal(receipt.unchanged, false)
  assert.equal(receipt.beforeLength, before.length)
  assert.equal(receipt.afterLength, after.length)
  const position = before.indexOf(removed)
  assert.ok(position >= 0)
  assert.deepEqual(receipt.patches, [{
    start: position, end: position + removed.length, text: inserted, removed,
  }])
  const delta = receipt.patches[0]!
  assert.equal(before.slice(0, delta.start) + delta.text + before.slice(delta.end), after)
}
