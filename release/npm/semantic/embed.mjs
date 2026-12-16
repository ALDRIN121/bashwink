import { readFileSync, statSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { dirname, join } from "node:path"
import * as ort from "./runtime.mjs"
import { Tokenizer } from "./tokenizers.mjs"

const directory = dirname(fileURLToPath(import.meta.url))
const model = join(directory, "model.onnx")
let ready
// T20: bounded byte budget (not just an entry count) and in-flight dedupe for
// identical concurrent requests. The key includes the preprocessing version;
// Cache keys include preprocessing version and the loaded model/tokenizer
// revision (size + mtime of the on-disk artifacts; one model directory per process).
const PREPROCESS_VERSION = "mean-pool-256-v1"
function artifactStamp(file) {
  try {
    const stat = statSync(file)
    return `${file}:${stat.size}:${Math.floor(stat.mtimeMs)}`
  } catch {
    return `${file}:missing`
  }
}
const MODEL_REVISION = [
  artifactStamp(model),
  artifactStamp(join(directory, "tokenizer.json")),
  artifactStamp(join(directory, "tokenizer_config.json")),
].join("|")
const CACHE_MAX_BYTES = 32 * 1024 * 1024
const CACHE_MAX_ENTRIES = 4096
const cache = new Map()
const inflight = new Map()
let cacheBytes = 0

function cacheKey(text) {
  return PREPROCESS_VERSION + "\u0000" + MODEL_REVISION + "\u0000" + text
}

function cacheBytesOf(key, vector) {
  return key.length * 2 + vector.length * 8 + 64
}

async function setup() {
  if (!ready) {
    ready = (async () => {
      const tokenizer = new Tokenizer(
        JSON.parse(readFileSync(join(directory, "tokenizer.json"), "utf8")),
        JSON.parse(readFileSync(join(directory, "tokenizer_config.json"), "utf8")),
      )
      ort.env.wasm.numThreads = 1
      // ONNX Runtime loads its WebAssembly glue with a dynamic import() of this prefix. A bare
      // path is only a valid specifier on POSIX: on Windows `C:\...` parses as a URL with the
      // scheme `c:`, which Node's ESM loader rejects. A file:// URL works on every platform.
      ort.env.wasm.wasmPaths = new URL("./", import.meta.url).href
      const session = await ort.InferenceSession.create(model, { executionProviders: ["wasm"] })
      return { tokenizer, session }
    })()
  }
  return ready
}

async function computeEmbedding(text) {
  const { tokenizer, session } = await setup()
  const ids = tokenizer.encode(text).ids
  const input = ids.length > 256 ? [...ids.slice(0, 255), 102] : ids
  const dims = [1, input.length]
  const tensors = Object.fromEntries(session.inputNames.map((name) => [
    name,
    new ort.Tensor("int64", BigInt64Array.from(input.map((id) =>
      BigInt(name === "input_ids" ? id : name === "attention_mask" ? 1 : 0),
    )), dims),
  ]))
  const outputs = await session.run(tensors)
  const tensor = outputs[session.outputNames[0]]
  const width = tensor.dims[2]
  const vector = Array.from({ length: width }, (_, column) => {
    let sum = 0
    for (let row = 0; row < input.length; row += 1) sum += tensor.data[row * width + column]
    return sum / input.length
  })
  const norm = Math.sqrt(vector.reduce((sum, value) => sum + value * value, 0))
  return vector.map((value) => value / norm)
}

function remember(key, vector) {
  const bytes = cacheBytesOf(key, vector)
  if (bytes > CACHE_MAX_BYTES) return
  if (cache.has(key)) {
    cacheBytes -= cache.get(key).bytes
    cache.delete(key)
  }
  while (cache.size > 0 && (cache.size >= CACHE_MAX_ENTRIES || cacheBytes + bytes > CACHE_MAX_BYTES)) {
    const oldestKey = cache.keys().next().value
    cacheBytes -= cache.get(oldestKey).bytes
    cache.delete(oldestKey)
  }
  cache.set(key, { vector, bytes })
  cacheBytes += bytes
}

async function embed(text) {
  const key = cacheKey(text)
  const existing = cache.get(key)
  if (existing) return existing.vector
  let pending = inflight.get(key)
  if (!pending) {
    pending = computeEmbedding(text)
      .then((vector) => {
        remember(key, vector)
        return vector
      })
      .finally(() => {
        inflight.delete(key)
      })
    inflight.set(key, pending)
  }
  return await pending
}

export async function similarityScores(query, documents) {
  const target = await embed(query)
  const scores = []
  for (const document of documents) {
    const vector = await embed(document)
    scores.push(vector.reduce((sum, value, index) => sum + value * target[index], 0))
  }
  return scores
}
