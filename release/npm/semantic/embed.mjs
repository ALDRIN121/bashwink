import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { dirname, join } from "node:path"
import * as ort from "./runtime.mjs"
import { Tokenizer } from "./tokenizers.mjs"

const directory = dirname(fileURLToPath(import.meta.url))
const model = join(directory, "model.onnx")
let ready
const cache = new Map()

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

async function embed(text) {
  const existing = cache.get(text)
  if (existing) return existing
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
  const normalized = vector.map((value) => value / norm)
  if (cache.size >= 256) cache.delete(cache.keys().next().value)
  cache.set(text, normalized)
  return normalized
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
