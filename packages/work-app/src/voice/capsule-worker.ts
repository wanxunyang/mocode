import { parentPort } from 'node:worker_threads';
import { transcribe, warmUpRecognizer } from './asr.js';

const port = parentPort;
if (!port || !warmUpRecognizer()) throw new Error('Capsule recognizer unavailable');

// 每次只处理一个片段。原始声音既不回传也不写入日志。
port.on('message', ({ type, samples, sampleRate, generation, segmentId }) => {
  if (type === 'close') { port.close(); return; }
  try {
    const text = transcribe(samples, sampleRate);
    port.postMessage({ type, generation, segmentId, text });
  } catch {
    port.postMessage({ type, generation, segmentId, text: null });
  }
});
