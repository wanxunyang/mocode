import { readFileSync, writeFileSync } from 'node:fs';

/** 仅供下载本地 SenseVoice，同一套权重不因下载源切换而失效。 */
export const voiceSources = [
  { name: 'huggingface', model: 'SenseVoice Small (int8)', host: 'huggingface.co' },
  { name: 'hf-mirror', model: 'SenseVoice Small (int8)', host: 'hf-mirror.com' },
] as const;

export class VoiceSelection {
  constructor(private readonly file: string) {}

  get selected() {
    try {
      // 只读新字段，旧语音预设即便与源同名也不生效。
      const { source } = JSON.parse(readFileSync(this.file, 'utf8'));
      return voiceSources.find(item => item.name === source)?.name ?? voiceSources[0].name;
    } catch {
      return voiceSources[0].name;
    }
  }

  options() { return voiceSources; }

  select(source: string) {
    if (!voiceSources.some(item => item.name === source)) throw new Error('无效的语音模型下载源');
    writeFileSync(this.file, JSON.stringify({ source }));
  }

  // 兼容胶囊旧入口；不再提供远程转写器。
  resolve(): undefined { return undefined; }
}
