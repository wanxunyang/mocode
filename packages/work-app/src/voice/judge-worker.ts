import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { Tokenizer } from '@huggingface/tokenizers';
import { InferenceSession, Tensor } from 'onnxruntime-node';
import { checkEmbeddingAsset } from '../embedding/assets.js';
import { judgeModel } from './judge-model.js';

const directory = process.argv.at(-1)!;
async function load() {
  for (const asset of judgeModel.assets) {
    if (!await checkEmbeddingAsset(path.join(directory, asset.name), asset)) throw new Error('模型文件校验失败，请重新下载');
  }
  const json = async (name: string) => JSON.parse(await readFile(path.join(directory, name), 'utf8'));
  const tokenizer = new Tokenizer(await json('tokenizer.json'), await json('tokenizer_config.json'));
  const session = await InferenceSession.create(path.join(directory, 'model.onnx'), {
    executionProviders: ['cpu'], intraOpNumThreads: 4, interOpNumThreads: 1,
  });
  return { tokenizer, session };
}

let model: ReturnType<typeof load> | undefined;
async function classify(system: string, user: string): Promise<string> {
  const { tokenizer, session } = await (model ??= load());
  const clean = (s: string) => s.replaceAll('<|', '< |');
  const prompt = `<|im_start|>system\n${clean(system)}<|im_end|>\n<|im_start|>user\n${clean(user)}<|im_end|>\n<|im_start|>assistant\n`;
  const ids: number[] = tokenizer.encode(prompt, { add_special_tokens: false }).ids;
  const n = ids.length;
  // 完整 logits 每 token 占用约 594 KiB；不截掉可能改变语义的尾部否定词。
  if (!n || n > 1024) throw new Error('语音判断上下文过长');
  const int64 = (values: bigint[]) => new Tensor('int64', BigInt64Array.from(values), [1, n]);
  const feeds: Record<string, Tensor> = {
    input_ids: int64(ids.map(BigInt)), attention_mask: int64(Array<bigint>(n).fill(1n)),
    position_ids: int64(ids.map((_, i) => BigInt(i))),
  };
  for (let layer = 0; layer < 24; layer++) {
    for (const kind of ['key', 'value']) {
      feeds[`past_key_values.${layer}.${kind}`] = new Tensor('float32', new Float32Array(0), [1, 2, 0, 64]);
    }
  }
  const { logits } = await session.run(feeds, ['logits']);
  try {
    const data = logits.data;
    if (!(data instanceof Float32Array) || data.length !== n * 151936) throw new Error('模型输出无效');
    const start = data.length - 151936;
    let best = 0;
    for (let i = 0; i < 151936; i++) {
      if (!Number.isFinite(data[start + i])) throw new Error('模型输出无效');
      if (data[start + i] > data[start + best]) best = i;
    }
    // 固定版本词表：0..9 = 15..24。非数字不能强制映射成动作。
    return best >= 15 && best <= 24 ? String(best - 15) : '0';
  } finally { logits.dispose(); }
}

process.parentPort.on('message', async ({ data }) => {
  const { id, system, user } = data;
  try { process.parentPort.postMessage({ id, digit: await classify(system, user) }); }
  catch (error) { process.parentPort.postMessage({ id, error: error instanceof Error ? error.message : '本地判断失败' }); }
});
