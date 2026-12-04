import { fstat, realpathSync, type BigIntStats } from "node:fs"
import { lstat, readdir } from "node:fs/promises"
import path from "node:path"
import { layer } from "@effect/platform-node/NodeFileSystem"
import { Context, Effect, FileSystem, Layer, Schema } from "effect"
import type { PlatformError } from "effect/PlatformError"
import { lookup } from "mime-types"
import { makeLocationNode } from "./effect/app-node.js"

export namespace FSUtil {
  export class FileSystemError extends Schema.TaggedErrorClass<FileSystemError>()("FileSystemError", {
    method: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  }) {
    override get message() {
      const detail = this.cause instanceof Error ? this.cause.message : this.cause && String(this.cause)
      return `Filesystem operation failed: ${this.method}${detail ? `: ${detail}` : ""}`
    }
  }

  export type Error = PlatformError | FileSystemError

  export interface DirEntry {
    readonly name: string
    readonly type: "file" | "directory" | "symlink" | "other"
  }

  export interface Interface extends Pick<FileSystem.FileSystem, "open" | "realPath" | "stat"> {
    readonly isDir: (path: string) => Effect.Effect<boolean>
    readonly pathIdentity: (path: string) => Effect.Effect<BigIntStats, Error>
    readonly fileIdentity: (file: FileSystem.File) => Effect.Effect<BigIntStats, Error>
    readonly readDirectoryEntries: (path: string) => Effect.Effect<DirEntry[], Error>
  }

  export class Service extends Context.Service<Service, Interface>()("@orchestra/FileSystem") {}

  const readFileSystem = Layer.effect(
    Service,
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      return Service.of({
        open: fs.open,
        realPath: fs.realPath,
        stat: fs.stat,
        isDir: (path) => fs.stat(path).pipe(
          Effect.map((item) => item.type === "Directory"),
          Effect.orElseSucceed(() => false),
        ),
        pathIdentity: (path) => Effect.tryPromise({
          try: () => lstat(path, { bigint: true }),
          catch: (cause) => new FileSystemError({ method: "pathIdentity", cause }),
        }),
        fileIdentity: (file) => Effect.tryPromise({
          try: () => new Promise<BigIntStats>((resolve, reject) => {
            fstat(file.fd, { bigint: true }, (error, info) => {
              if (error) return reject(error)
              resolve(info)
            })
          }),
          catch: (cause) => new FileSystemError({ method: "fileIdentity", cause }),
        }),
        readDirectoryEntries: (path) => Effect.tryPromise({
          try: async () => (await readdir(path, { withFileTypes: true })).map(
            (entry): DirEntry => ({
              name: entry.name,
              type: entry.isDirectory() ? "directory" : entry.isSymbolicLink() ? "symlink" : entry.isFile() ? "file" : "other",
            }),
          ),
          catch: (cause) => new FileSystemError({ method: "readDirectoryEntries", cause }),
        }),
      })
    }),
  ).pipe(Layer.provide(layer))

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
