import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { Tokenizer } from '@huggingface/tokenizers';
import { InferenceSession, Tensor } from 'onnxruntime-node';
import type { OwnerGraphSearchDocument, OwnerGraphSearchHit } from '@mocode/protocol/host';
import { checkEmbeddingAsset, EMBEDDING_INDEX_FILE, writeEmbeddingJson } from './assets.js';
import { EMBEDDING_MODELS } from './models.js';

export interface EmbeddingWorkerRequest {
  id: number;
  documents: OwnerGraphSearchDocument[];
  query?: string;
}

export type EmbeddingWorkerReply = { id: number; hits: OwnerGraphSearchHit[] } | { id: number; error: string };

const [modelId, directory] = process.argv.slice(-2);
const model = EMBEDDING_MODELS.find((entry) => entry.id === modelId)!;
if (!model || !directory || !process.parentPort) throw new Error('invalid embedding process arguments');
const indexPath = path.join(directory, EMBEDDING_INDEX_FILE);
const MAX_TOKENS = 512;
const BATCH_SIZE = 12;
const VECTOR_LIMIT = 10;
const bytesPerVector = model.dimension * Float32Array.BYTES_PER_ELEMENT;

async function init() {
  for (const asset of model.assets) {
    if (!await checkEmbeddingAsset(path.join(directory, asset.name), asset)) throw new Error('embedding model file integrity check failed');
  }
  const config = JSON.parse(await readFile(path.join(directory, 'tokenizer_config.json'), 'utf8'));
  const tokenizer = new Tokenizer(JSON.parse(await readFile(path.join(directory, 'tokenizer.json'), 'utf8')), config);
  const session = await InferenceSession.create(path.join(directory, 'model.onnx'), {
    executionProviders: ['cpu'], intraOpNumThreads: 4, interOpNumThreads: 1,
  });
  return { tokenizer, session };
}

let backend: ReturnType<typeof init> | undefined;
async function embed(texts: string[]): Promise<Float32Array[]> {
  const { tokenizer, session } = await (backend ??= init());
  const tokens = texts.map((text) => {
    const { ids } = tokenizer.encode(text.slice(0, 8192), { add_special_tokens: true });
    // 两个模型的后处理都带末尾分隔符，截断时保留。
    return ids.length > MAX_TOKENS ? [...ids.slice(0, MAX_TOKENS - 1), ids.at(-1)!] : ids;
  });
  const width = Math.max(...tokens.map((ids) => ids.length));
  const ids = new BigInt64Array(tokens.length * width).fill(BigInt(model.padId));
  const masks = new BigInt64Array(ids.length);
  for (const [i, row] of tokens.entries()) {
    for (const [j, token] of row.entries()) {
      ids[i * width + j] = BigInt(token);
      masks[i * width + j] = 1n;
    }
  }
  const dims = [tokens.length, width];
  const feed: Record<string, Tensor> = {
    input_ids: new Tensor('int64', ids, dims), attention_mask: new Tensor('int64', masks, dims),
  };
  if (session.inputNames.includes('token_type_ids')) {
    feed.token_type_ids = new Tensor('int64', new BigInt64Array(ids.length), dims);
  }
  const result = await session.run(feed);
  const hidden = result.last_hidden_state ?? result[session.outputNames[0]!];
  if (!hidden || hidden.type !== 'float32' || hidden.dims.length !== 3 || hidden.dims[2] !== model.dimension) {
    throw new Error('unexpected embedding output');
  }
  const data = hidden.data as Float32Array;
  const stride = hidden.dims[1]! * model.dimension;
  return tokens.map((_, row) => {
    const vector = data.slice(row * stride, row * stride + model.dimension);
    let square = 0;
    for (const value of vector) square += value * value;
    const norm = Math.sqrt(square);
    if (!Number.isFinite(norm) || norm === 0) throw new Error('invalid embedding vector');
    return vector.map((value) => value / norm);
  });
}

async function readVectorCache(): Promise<Map<string, Float32Array>> {
  const entries = new Map<string, Float32Array>();
  try {
    const raw = JSON.parse(await readFile(indexPath, 'utf8')) as { dimension?: number; entries?: Record<string, unknown> };
    if (raw.dimension !== model.dimension || !raw.entries) return entries;
    for (const [key, value] of Object.entries(raw.entries)) {
      if (typeof value !== 'string' || value.length !== 4 * Math.ceil(bytesPerVector / 3)) continue;
      const decoded = Buffer.from(value, 'base64');
      if (decoded.byteLength !== bytesPerVector) continue;
      const copy = new Float32Array(model.dimension);
      new Uint8Array(copy.buffer).set(decoded);
      if (copy.every(Number.isFinite)) entries.set(key, copy);
    }
  } catch {
    // 缓存可重建。语义查询不会因旧缓存损坏而丢失。
  }
  return entries;
}

let cache: Map<string, Float32Array> | undefined;
async function indexDocuments(documents: OwnerGraphSearchDocument[]) {
  await (backend ??= init());
  const previous = cache ??= await readVectorCache();
  const rows = documents.map((doc) => ({ doc, key: createHash('sha256').update(doc.text).digest('hex') }));
  const next = new Map<string, Float32Array>();
  const missing = new Map<string, string>();
  for (const { key, doc } of rows) {
    const vector = previous.get(key);
    if (vector) next.set(key, vector);
    else missing.set(key, doc.text);
  }
  const batchItems = [...missing];
  for (let i = 0; i < batchItems.length; i += BATCH_SIZE) {
    const batch = batchItems.slice(i, i + BATCH_SIZE);
    const vectors = await embed(batch.map(([, text]) => text));
    batch.forEach(([key], index) => next.set(key, vectors[index]!));
  }
  cache = next;
  if (missing.size || next.size !== previous.size) {
    const entries = Object.fromEntries([...next].map(([key, vector]) => [key, Buffer.from(vector.buffer).toString('base64')]));
    await writeEmbeddingJson(indexPath, { dimension: model.dimension, entries }).catch(() => {});
  }
  return rows;
}

async function search(request: EmbeddingWorkerRequest): Promise<OwnerGraphSearchHit[]> {
  const rows = await indexDocuments(request.documents);
  if (!request.query || !rows.length) return [];
  const [query] = await embed([model.queryPrefix + request.query]);
  const best = new Map<string, OwnerGraphSearchHit>();
  for (const { doc, key } of rows) {
    const vector = cache!.get(key)!;
    let score = 0;
    for (let i = 0; i < vector.length; i++) score += vector[i]! * query![i]!;
    if (score >= model.threshold && score > (best.get(doc.id)?.score ?? -Infinity)) {
      best.set(doc.id, { id: doc.id, score, fact: doc.fact });
    }
  }
  return [...best.values()].sort((a, b) => b.score - a.score || a.id.localeCompare(b.id)).slice(0, VECTOR_LIMIT);
}

const port = process.parentPort;
let queue = Promise.resolve();
port.on('message', ({ data: request }: { data: EmbeddingWorkerRequest }) => {
  queue = queue.then(async () => {
    try {
      port.postMessage({ id: request.id, hits: await search(request) } satisfies EmbeddingWorkerReply);
    } catch (error) {
      port.postMessage({ id: request.id, error: error instanceof Error ? error.message : String(error) } satisfies EmbeddingWorkerReply);
    }
  });
});
