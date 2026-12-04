import { parentPort, workerData } from "node:worker_threads"
import { Effect, Schema } from "effect"
import { DocumentWork } from "./work.js"

const Request = Schema.Struct({ kind: Schema.Literals(["pdf", "sheet"]), input: Schema.Unknown,
  data: Schema.Array(Schema.Uint8Array) })

const run = async () => {
  const request = Schema.decodeUnknownSync(Request)(workerData)
  const { operate } = request.kind === "pdf" ? await import("./pdf.js") : await import("../sheet/workbook.js")
  return DocumentWork.requireReply(await operate(request.input, request.data))
}

void Effect.runPromise(Effect.tryPromise({
  try: run,
  catch: (error) => error instanceof DocumentWork.Failure ? error : DocumentWork.failure(),
}).pipe(Effect.match({
  onSuccess: (result) => parentPort?.postMessage(result),
  onFailure: (error) => parentPort?.postMessage({ status: "error", code: error.code }),
})))
