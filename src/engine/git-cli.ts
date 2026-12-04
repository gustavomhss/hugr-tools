export * as GitCli from "./git-cli.js"

import { execFile } from "node:child_process"
import { constants } from "node:fs"
import { access, stat } from "node:fs/promises"
import path from "node:path"
import { promisify } from "node:util"
import { Context, Duration, Effect, Layer } from "effect"
import { makeLocationNode } from "./effect/app-node.js"

interface Options {
  readonly cwd: string
  readonly env: Record<string, string>
  readonly extendEnv: false
  readonly maxOutputBytes: number
  readonly timeout: Duration.Input
}
interface Result {
  readonly exitCode: number
  readonly stdout: Buffer
  readonly truncated: boolean
}
export interface Interface {
  readonly run: (args: string[], options: Options) => Effect.Effect<Result>
}
export class Service extends Context.Service<Service, Interface>()("@hugr-tools/GitCli") {}

const execute = promisify(execFile)
const failed = (truncated = false): Result => ({ exitCode: 1, stdout: Buffer.alloc(0), truncated })

async function executable(env: Record<string, string>): Promise<string | undefined> {
  const searchPath = Object.entries(env).find(([key]) => key.toUpperCase() === "PATH")?.[1] ?? ""
  const name = process.platform === "win32" ? "git.exe" : "git"
  // Resolve before selecting the target repository cwd. Relative PATH entries may change meaning there.
  for (const directory of searchPath.split(path.delimiter).filter(path.isAbsolute)) {
    const candidate = path.join(directory, name)
    try {
      if (!(await stat(candidate)).isFile()) continue
      await access(candidate, constants.X_OK)
      return candidate
    } catch {
      continue
    }
  }
}

const run: Interface["run"] = (args, options) => Effect.tryPromise({
  try: async (signal) => {
    const binary = await executable(options.env)
    if (!binary || signal.aborted) return failed()
    const result = await execute(binary, args, {
      cwd: options.cwd, env: options.env, encoding: "buffer", windowsHide: true,
      maxBuffer: options.maxOutputBytes, timeout: Duration.toMillis(options.timeout), signal,
    })
    return { exitCode: 0, stdout: result.stdout, truncated: false } satisfies Result
  },
  catch: (error) => failed(error !== null && typeof error === "object" && "code" in error &&
    error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER"),
}).pipe(Effect.catch(Effect.succeed))

export const node = makeLocationNode({ service: Service, layer: Layer.succeed(Service, { run }), deps: [] })
