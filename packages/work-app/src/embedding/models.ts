export interface EmbeddingAsset {
  name: 'model.onnx' | 'tokenizer.json' | 'tokenizer_config.json';
  source: string;
  bytes: number;
  sha256: string;
}

export interface EmbeddingModel {
  id: string;
  name: string;
  repo: string;
  revision: string;
  dimension: number;
  threshold: number;
  queryPrefix: string;
  padId: number;
  assets: readonly EmbeddingAsset[];
}

export const DEFAULT_EMBEDDING_MODEL = 'granite-97m';

export const EMBEDDING_MODELS: readonly EmbeddingModel[] = [
  {
    id: DEFAULT_EMBEDDING_MODEL,
    name: 'Granite 97M Multilingual R2',
    repo: 'ibm-granite/granite-embedding-97m-multilingual-r2',
    revision: 'c61e626',
    dimension: 384,
    // 0.75 是实测值，不是估的：用本机真实向量索引（326 条）跑 24 条「换一种说法」的中文查询，
    // 走真实 searchEntriesHybrid 融合后比 top3 命中（多 6 条、不丢原有的）：
    //   0.70/0.72 无净收益（过线太多，融合被噪声稀释）｜0.74 +1｜0.75 +6｜0.76 +5｜0.77/0.78 +3
    // 纯关键词基线是 top3 9/24。原值 0.78 只适合查询里直接带条目原词（分数天然 0.85+）的场景。
    threshold: 0.75,
    queryPrefix: '',
    padId: 179935,
    assets: [
      { name: 'model.onnx', source: 'onnx/model_quint8_avx2.onnx', bytes: 98_247_878,
        sha256: 'a6022dd8220ea6f6595562a1328ee216f4a94faa55362f2f4747c80f1e78772e' },
      { name: 'tokenizer.json', source: 'tokenizer.json', bytes: 25_301_672,
        sha256: '4f2842d568e2724370aec203652a42ac783c7937f8347a1a2cc7506d71f1582f' },
      { name: 'tokenizer_config.json', source: 'tokenizer_config.json', bytes: 12_860,
        sha256: '6ed69389e30a8ecabfce2f9ebcdf0c908b34056f24d994340f2f216521c057d5' },
    ],
  },
  {
    id: 'bge-small-zh',
    name: 'BGE Small ZH v1.5',
    repo: 'Xenova/bge-small-zh-v1.5',
    revision: '75c43b0',
    dimension: 512,
    threshold: 0.58,
    queryPrefix: '为这个句子生成表示以用于检索相关文章：',
    padId: 0,
    assets: [
      { name: 'model.onnx', source: 'onnx/model_int8.onnx', bytes: 23_903_394,
        sha256: 'b9837c19ce154ff0726d398ee77abbc03a7faf0476c6f93016c84e531be7ebb5' },
      { name: 'tokenizer.json', source: 'tokenizer.json', bytes: 439_125,
        sha256: '48cea5d44424912a6fd1ea647bf4fe50b55ab8b1e5879c3275f80e339e8fae26' },
      { name: 'tokenizer_config.json', source: 'tokenizer_config.json', bytes: 367,
        sha256: 'e6f3b96db926a37d4039995fbf5ad17de158dfb8f6343d607e4dbaad18d75f5a' },
    ],
  },
];

export interface EmbeddingOperation {
  modelId: string;
  phase: 'download' | 'index';
  percent: number;
}

export interface EmbeddingSettingsStatus {
  activeModel: string | null;
  defaultModel: string;
  operation: EmbeddingOperation | null;
  models: { id: string; name: string; bytes: number; ready: boolean }[];
}

export type EmbeddingAction = 'download' | 'enable' | 'disable' | 'remove' | 'cancel';

export interface EmbeddingSettingsResult {
  ok: boolean;
  status: EmbeddingSettingsStatus;
  message?: string;
  cancelled?: boolean;
}
