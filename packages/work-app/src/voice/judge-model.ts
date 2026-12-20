import type { EmbeddingModel } from '../embedding/models.js';

// 复用已有下载器的镜像切换、临时文件和 SHA256 校验；不注册为向量模型。
export const judgeModel: EmbeddingModel = {
  id: 'qwen2.5-0.5b-instruct-int8', name: 'Qwen2.5-0.5B-Instruct INT8',
  repo: 'onnx-community/Qwen2.5-0.5B-Instruct', revision: '22942cb7d7ba4cc81bb4673549ca4d4614469b5e',
  dimension: 896, threshold: 0, queryPrefix: '', padId: 151643,
  assets: [
    { name: 'tokenizer.json', source: 'tokenizer.json', bytes: 7031673, sha256: 'a8506e7111b80c6d8635951a02eab0f4e1a8e4e5772da83846579e97b16f61bf' },
    { name: 'tokenizer_config.json', source: 'tokenizer_config.json', bytes: 7849, sha256: '6a14243f0ae04884e597b3f032c05e15de9f417318fdcac24ab4e2680e691430' },
    { name: 'model.onnx', source: 'onnx/model_int8.onnx', bytes: 512096557, sha256: '41834041ab1b29eff9fc592f1a29a1844133aea35832ea9fa91682be13016100' },
  ],
};
