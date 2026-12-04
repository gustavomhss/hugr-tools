import { constants, realpathSync, type BigIntStats } from "node:fs"
import { lstat, open, readdir, realpath, stat, type FileHandle } from "node:fs/promises"
import path from "node:path"
import { Context, Effect, Layer, Option, Schema, type Scope } from "effect"
import { lookup } from "mime-types"
import { makeLocationNode } from "./effect/app-node.js"

export namespace FSUtil {
  export class FileSystemError extends Schema.TaggedError<FileSystemError>()("FileSystemError", {
    method: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  }) {
    override get message() {
      const detail = this.cause instanceof Error ? this.cause.message : this.cause && String(this.cause)
      return `Filesystem operation failed: ${this.method}${detail ? `: ${detail}` : ""}`
    }
  }

  export type Error = FileSystemError

  export interface DirEntry {
    readonly name: string
    readonly type: "file" | "directory" | "symlink" | "other"
  }

  interface OpenFile {
    readonly handle: FileHandle
    readonly readAlloc: (size: number) => Effect.Effect<Option.Option<Uint8Array>, Error>
  }

  export interface Interface {
    readonly open: (path: string) => Effect.Effect<OpenFile, Error, Scope.Scope>
    readonly realPath: (path: string) => Effect.Effect<string, Error>
    readonly stat: (path: string) => Effect.Effect<{ type: "Directory" | "File" | "Other" }, Error>
    readonly isDir: (path: string) => Effect.Effect<boolean>
    readonly pathIdentity: (path: string) => Effect.Effect<BigIntStats, Error>
    readonly fileIdentity: (file: OpenFile) => Effect.Effect<BigIntStats, Error>
    readonly readDirectoryEntries: (path: string) => Effect.Effect<DirEntry[], Error>
  }

  export class Service extends Context.Service<Service, Interface>()("HuGR/Read/FileSystem") {}

  const operation = <A>(method: string, run: () => Promise<A>) => Effect.tryPromise({
    try: run,
    catch: (cause) => new FileSystemError({ method, cause }),
  })
  const readFlags = process.platform === "win32" ? constants.O_RDONLY
    : constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK

  const readFileSystem = Layer.succeed(Service, {
    open: (path) => Effect.acquireRelease(operation("open", () => open(path, readFlags)),
      (handle) => Effect.promise(() => handle.close())).pipe(Effect.map((handle) => ({
        handle,
        readAlloc: (size) => operation("read", async () => {
          const buffer = Buffer.allocUnsafe(size)
          const { bytesRead } = await handle.read(buffer, 0, size, null)
          return bytesRead === 0 ? Option.none() : Option.some(buffer.subarray(0, bytesRead))
        }),
      }))),
    realPath: (path) => operation("realpath", () => realpath(path)),
    stat: (path) => operation("stat", async () => {
      const item = await stat(path)
      return { type: item.isDirectory() ? "Directory" : item.isFile() ? "File" : "Other" }
    }),
    isDir: (path) => operation("stat", () => stat(path)).pipe(
      Effect.map((item) => item.isDirectory()),
      Effect.orElseSucceed(() => false),
    ),
    pathIdentity: (path) => operation("pathIdentity", () => lstat(path, { bigint: true })),
    fileIdentity: (file) => operation("fileIdentity", () => file.handle.stat({ bigint: true })),
    readDirectoryEntries: (path) => operation("readDirectoryEntries", async () =>
      (await readdir(path, { withFileTypes: true })).map(
        (entry): DirEntry => ({
          name: entry.name,
          type: entry.isDirectory() ? "directory" : entry.isSymbolicLink() ? "symlink" : entry.isFile() ? "file" : "other",
        }),
      )),
  })

  export const node = makeLocationNode({ service: Service, layer: readFileSystem, deps: [] })

  export function mimeType(path: string): string {
    return lookup(path) || "application/octet-stream"
  }

  export function normalizePath(value: string): string {
    if (process.platform !== "win32") return value
    const resolved = path.resolve(windowsPath(value))
    try {
      return realpathSync.native(resolved)
    } catch {
      return resolved
    }
  }

  export function windowsPath(path: string): string {
    if (process.platform !== "win32") return path
    return path
      .replace(/^\/([a-zA-Z]):(?:[\\/]|$)/, (_, drive) => `${drive.toUpperCase()}:/`)
      .replace(/^\/([a-zA-Z])(?:\/|$)/, (_, drive) => `${drive.toUpperCase()}:/`)
      .replace(/^\/cygdrive\/([a-zA-Z])(?:\/|$)/, (_, drive) => `${drive.toUpperCase()}:/`)
      .replace(/^\/mnt\/([a-zA-Z])(?:\/|$)/, (_, drive) => `${drive.toUpperCase()}:/`)
  }

  /** Compare already-resolved path spellings without ever following either path again. */
  export function samePath(expected: string, actual: string) {
    return path.relative(windowsPath(expected), windowsPath(actual)) === ""
  }

  export function sameIdentity(before: BigIntStats, after: BigIntStats) {
    return before.ino !== 0n && before.ino === after.ino && before.dev === after.dev
  }

  export function contains(parent: string, child: string) {
    const result = path.relative(parent, child)
    return result === "" || (!path.isAbsolute(result) && result !== ".." && !result.startsWith(`..${path.sep}`))
  }
}
