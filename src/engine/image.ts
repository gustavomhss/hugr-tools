export * as Image from "./image.js"

import { Context, Effect, Layer, Schema } from "effect"
import { make } from "./image/photon.js"
import type { FileSystem } from "./filesystem.js"

export class ResizerUnavailableError extends Schema.TaggedErrorClass<ResizerUnavailableError>()(
  "Image.ResizerUnavailableError", {},
) {}

export class DecodeError extends Schema.TaggedErrorClass<DecodeError>()("Image.DecodeError", {
  resource: Schema.String,
}) {
  override get message() {
    return `Image could not be decoded: ${this.resource}`
  }
}

export class SizeError extends Schema.TaggedErrorClass<SizeError>()("Image.SizeError", {
  resource: Schema.String,
  width: Schema.Number,
  height: Schema.Number,
  bytes: Schema.Number,
  maxWidth: Schema.Number,
  maxHeight: Schema.Number,
  maxBytes: Schema.Number,
}) {
  override get message() {
    return `Image ${this.resource} exceeds the image output limit.`
  }
}

type ImageContent = FileSystem.Content & { readonly encoding: "base64" }

export class Service extends Context.Service<Service, {
  readonly normalize: (resource: string, content: ImageContent) =>
    Effect.Effect<ImageContent, ResizerUnavailableError | DecodeError | SizeError>
}>()("HuGR/Read/Image") {}

const layer = Layer.effect(Service, Effect.gen(function* () {
  const normalize = yield* make
  return Service.of({
    normalize: (resource, image) => normalize(resource, image, {
      autoResize: true,
      maxWidth: 2_000,
      maxHeight: 2_000,
      maxBase64Bytes: 5 * 1024 * 1024,
    }),
  })
}))

export const node = { layer }
