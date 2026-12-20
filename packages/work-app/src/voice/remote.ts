import { readFileSync, writeFileSync } from 'node:fs';
import { listPresetFiles } from '../provider-store.js';

type Model = { baseURL: string; apiKey: string; model: string };
export type RemoteVoice = (samples: Float32Array, rate: number, signal?: AbortSignal) => Promise<string>;

function wav(samples: Float32Array, rate: number): Blob {
  if (!Number.isInteger(rate) || rate < 8000 || rate > 192000) throw new Error('音频采样率无效');
  const size = samples.length * 2;
  const data = new ArrayBuffer(44 + size);
  const view = new DataView(data);
  const label = (offset: number, text: string) => new Uint8Array(data).set(new TextEncoder().encode(text), offset);
  label(0, 'RIFF'); view.setUint32(4, size + 36, true); label(8, 'WAVEfmt ');
  view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
  view.setUint32(24, rate, true); view.setUint32(28, rate * 2, true);
  view.setUint16(32, 2, true); view.setUint16(34, 16, true);
  label(36, 'data'); view.setUint32(40, size, true);
  samples.forEach((x, i) => view.setInt16(44 + i * 2, Math.max(-32768, Math.min(32767, Math.round(x * 32768))), true));
  return new Blob([data], { type: 'audio/wav' });
}

export function transcription(model: Model): RemoteVoice {
  const url = new URL(model.baseURL);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error('语音模型地址无效');
  url.pathname = url.pathname.replace(/\/+$/, '') + '/audio/transcriptions';
  return async (samples, rate, signal) => {
    const form = new FormData();
    form.append('model', model.model);
    form.append('file', wav(samples, rate), 'speech.wav');
    const timeout = AbortSignal.timeout(45000);
    const response = await fetch(url, { method: 'POST', redirect: 'error', body: form,
      headers: model.apiKey ? { Authorization: `Bearer ${model.apiKey}` } : {},
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    }).catch(() => { throw new Error(timeout.aborted ? '语音转写超时' : '无法连接语音转写服务'); });
    if (!response.ok) throw new Error(`语音转写失败（HTTP ${response.status}），请检查模型是否支持 /audio/transcriptions 及密钥`);
    const result = await response.json().catch(() => null) as { text?: unknown } | null;
    if (typeof result?.text !== 'string') throw new Error('语音服务未返回有效的 text 字段');
    return result.text.trim();
  };
}

// 仅持久化绑定信息，不复制密钥。地址或模型变更后须重新选择。
export class VoiceSelection {
  constructor(private readonly file: string, private readonly models: string) {}
  private presets() { return listPresetFiles(this.models).filter(({preset}) => preset.provider === 'openai'); }
  private read(): {name: string; endpoint?: string; model?: string} {
    try { return JSON.parse(readFileSync(this.file, 'utf8')); }
    catch { return { name: '' }; }
  }
  get selected() { return this.read().name; }
  options() {
    return this.presets().flatMap(({name, preset}) => {
      try { return [{name, model: preset.model, host: new URL(preset.baseURL).host}]; }
      catch { return []; }
    });
  }
  select(name: string) {
    const preset = name && this.presets().find(item => item.name === name)?.preset;
    if (name && !preset) throw new Error('语音模型不存在');
    const binding = preset ? {name, endpoint: endpointId(preset), model: preset.model} : {name: ''};
    writeFileSync(this.file, JSON.stringify(binding));
  }
  resolve(): RemoteVoice | undefined {
    const binding = this.read();
    if (!binding.name) return undefined;
    const preset = this.presets().find(item => item.name === binding.name)?.preset;
    if (!preset || endpointId(preset) !== binding.endpoint || preset.model !== binding.model) throw new Error('语音模型已变更或删除，请重新选择');
    return transcription(preset);
  }
}

function endpointId(model: Model) {
  const url = new URL(model.baseURL);
  return url.origin + url.pathname;
}
