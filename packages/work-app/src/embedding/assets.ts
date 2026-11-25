import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream, statSync } from 'node:fs';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { EmbeddingAsset, EmbeddingModel } from './models.js';

const HOSTS = ['https://huggingface.co', 'https://hf-mirror.com'];
export const EMBEDDING_INDEX_FILE = 'vectors-v1.json';
export const MEMORY_EMBEDDING_INDEX_FILE = 'memory-vectors-v1.json';
export type EmbeddingFetch = (url: string, init: RequestInit) => Promise<Response>;

export function fileHasSize(file: string, bytes: number): boolean {
  try {
    const info = statSync(file);
    return info.isFile() && info.size === bytes;
  } catch {
    return false;
  }
}

export async function checkEmbeddingAsset(file: string, asset: EmbeddingAsset): Promise<boolean> {
  if (!fileHasSize(file, asset.bytes)) return false;
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex') === asset.sha256;
}

export async function writeEmbeddingJson(target: string, contents: unknown): Promise<void> {
  await mkdir(path.dirname(target), { recursive: true });
  const temp = `${target}.${randomUUID()}.part`;
  try {
    await writeFile(temp, JSON.stringify(contents), { flag: 'wx' });
    await rename(temp, target);
  } finally {
    await rm(temp, { force: true }).catch(() => {});
  }
}

async function transfer(
  url: string, temporary: string, asset: EmbeddingAsset, signal: AbortSignal,
  progress: (bytes: number) => void, fetchFile: EmbeddingFetch,
): Promise<void> {
  const controller = new AbortController();
  const abort = () => controller.abort(signal.reason);
  signal.throwIfAborted();
  signal.addEventListener('abort', abort, { once: true });
  let timeout = setTimeout(() => controller.abort(new Error('download connection timed out')), 8000);
  const resetIdleTimeout = (): void => {
    clearTimeout(timeout);
    timeout = setTimeout(() => controller.abort(new Error('download timed out')), 20000);
  };
  try {
    const response = await fetchFile(url, { signal: controller.signal, cache: 'no-store' });
    if (!response.ok || !response.body) throw new Error(`HTTP ${response.status}`);
    resetIdleTimeout();
    const hash = createHash('sha256');
    let received = 0;
    const meter = new Transform({
      transform(chunk: Buffer, _encoding, done) {
        received += chunk.length;
        if (received > asset.bytes) return done(new Error('download exceeded its declared size'));
        resetIdleTimeout();
        hash.update(chunk);
        progress(received);
        done(null, chunk);
      },
    });
    await pipeline(
      Readable.fromWeb(response.body as import('node:stream/web').ReadableStream<Uint8Array>),
      meter, createWriteStream(temporary, { flags: 'wx' }), { signal: controller.signal },
    );
    if (received !== asset.bytes || hash.digest('hex') !== asset.sha256) throw new Error('model file checksum mismatch');
  } finally {
    clearTimeout(timeout);
    signal.removeEventListener('abort', abort);
    controller.abort();
  }
}

export async function downloadEmbeddingAssets(
  model: EmbeddingModel, directory: string, signal: AbortSignal,
  progress: (received: number, total: number) => void, fetchFile: EmbeddingFetch = fetch,
): Promise<void> {
  await mkdir(directory, { recursive: true });
  const total = model.assets.reduce((sum, asset) => sum + asset.bytes, 0);
  let completed = 0;
  for (const asset of model.assets) {
    signal.throwIfAborted();
    const target = path.join(directory, asset.name);
    const part = `${target}.${randomUUID()}.part`;
    if (!await checkEmbeddingAsset(target, asset)) {
      let lastError: unknown;
      for (const host of HOSTS) {
        signal.throwIfAborted();
        try {
          await transfer(`${host}/${model.repo}/resolve/${model.revision}/${asset.source}?download=true`, part, asset,
            signal, (bytes) => progress(completed + bytes, total), fetchFile);
          signal.throwIfAborted();
          await rename(part, target);
          lastError = undefined;
          break;
        } catch (error) {
          lastError = error;
        } finally {
          await rm(part, { force: true }).catch(() => {});
        }
      }
      signal.throwIfAborted();
      if (lastError) throw lastError;
    }
    completed += asset.bytes;
    progress(completed, total);
  }
}
