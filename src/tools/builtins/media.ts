import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { lstat, mkdir, open, realpath, unlink } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { getSandboxRoot } from '../../sandbox/root.js';
import { enforceSandbox } from '../../sandbox/policy.js';
import { readMediaConfig } from '../../media/config.js';
import { generateMedia } from '../../media/provider.js';
import type { Tool, ToolOutcome } from '../types.js';

type Kind = 'image' | 'video';
const inputLimit = 10 * 1024 * 1024;
function localPath(root: string, value: unknown) {
  if (
    typeof value !== 'string' ||
    !value ||
    path.isAbsolute(value) ||
    value
      .split(/[\\/]/)
      .some((p) => !p || p === '..' || /[:\x00-\x1f]|[. ]$|^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(p))
  )
    throw new Error('Use a workspace-relative file path without traversal');
  return path.join(root, value);
}
async function checkParent(root: string, file: string, create: boolean) {
  let dir = root;
  for (const part of path.relative(root, path.dirname(file)).split(path.sep).filter(Boolean)) {
    dir = path.join(dir, part);
    if (create)
      await mkdir(dir).catch((e) => {
        if (e.code !== 'EEXIST') throw e;
      });
    const stat = await lstat(dir);
    if (!stat.isDirectory() || stat.isSymbolicLink() || path.relative(dir, await realpath(dir)) !== '')
      throw new Error('Unsafe media directory');
  }
}
async function imageData(root: string, input: unknown) {
  const file = localPath(root, input);
  const denied = enforceSandbox('read_file', { path: file });
  if (denied) throw new Error(denied);
  await checkParent(root, file, false);
  const st = await lstat(file);
  if (!st.isFile() || st.size > inputLimit) throw new Error('Expected a regular image file of at most 10 MiB');
  const handle = await open(file, 'r');
  try {
    const opened = await handle.stat();
    if (opened.dev !== st.dev || opened.ino !== st.ino || opened.size !== st.size)
      throw new Error('Input file changed');
    const data = Buffer.alloc(st.size);
    await handle.readFile; // Read a bounded snapshot, not an unbounded growing file.
    let offset = 0;
    while (offset < data.length) {
      const { bytesRead } = await handle.read(data, offset, data.length - offset, offset);
      if (!bytesRead) throw new Error('Truncated image');
      offset += bytesRead;
    }
    const mime = data.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))
      ? 'png'
      : data[0] === 255 && data[1] === 216 && data[2] === 255
        ? 'jpeg'
        : null;
    if (!mime) throw new Error('Input must be PNG or JPEG');
    return `data:image/${mime};base64,${data.toString('base64')}`;
  } finally {
    await handle.close();
  }
}
const str = (description: string) => ({ type: 'string', minLength: 1, description });
function mediaTool(kind: Kind): Tool {
  return {
    name: `generate_${kind}`,
    risk: 'confirm',
    description:
      `Generate ${kind} using the configured paid API and save a new workspace file. Do not repeat a submission after an uncertain result.` +
      (kind === 'video' ? ' Resume using task_id only.' : ''),
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: kind === 'video' ? [] : ['prompt'],
      properties: {
        output_path: str('Optional new workspace-relative file. Defaults to assets/generated/.'),
        prompt: str('Describe the desired output'),
        ...(kind === 'image' ? { size: str('Provider-supported size e.g. 1024x1024') } : {}),
        ...(kind === 'video'
          ? {
              duration: { type: 'integer', minimum: 1, maximum: 120 },
              image_path: str('Optional local PNG/JPEG to upload as the first frame'),
              task_id: str('Resume an existing task instead of submitting a new one'),
            }
          : {}),
      },
    },
    async execute(args, ctx): Promise<ToolOutcome> {
      const cfg = readMediaConfig(kind);
      if (!cfg)
        return {
          status: 'denied',
          code: 'TOOL_DISABLED',
          retryable: false,
          output: 'Media generation not enabled or configured',
        };
      const controller = new AbortController();
      const abort = () => controller.abort();
      ctx?.signal?.addEventListener('abort', abort, { once: true });
      if (ctx?.signal?.aborted) abort();
      const timer = setTimeout(abort, kind === 'video' ? 45000 : 120000);
      let task = typeof args.task_id === 'string' ? args.task_id : undefined;
      try {
        controller.signal.throwIfAborted();
        if (task && (args.prompt !== undefined || args.image_path !== undefined || args.duration !== undefined))
          throw new Error('Pass task_id without generation parameters');
        if (!task && !String(args.prompt ?? '').trim()) throw new Error('Missing generation input');
        const ext = kind === 'video' ? 'mp4' : 'png';
        const root = await realpath(getSandboxRoot() || process.cwd());
        const file = localPath(root, args.output_path ?? `assets/generated/${randomUUID()}.${ext}`);
        if (path.extname(file).toLowerCase() !== `.${ext}`) throw new Error(`Expected a .${ext} output path`);
        const denied = enforceSandbox('write_file', { path: file });
        if (denied) throw new Error(denied);
        await checkParent(root, file, true);
        const exists = await lstat(file).catch((e) => {
          if (e.code !== 'ENOENT') throw e;
          return null;
        });
        if (exists) throw new Error('Output file already exists');
        const request = { ...args };
        if (args.image_path) request.image_data_url = await imageData(root, args.image_path);
        let result = await generateMedia(kind, cfg, request, controller.signal);
        for (let i = 0; result.task_id && i < 3; i++) {
          task = result.task_id;
          if (i || args.task_id) await delay(2000, undefined, { signal: controller.signal });
          result = await generateMedia('video', cfg, { task_id: task }, controller.signal);
        }
        if (result.task_id)
          return {
            status: 'success',
            code: 'OK',
            retryable: false,
            output: JSON.stringify({ status: 'pending', task_id: result.task_id }),
          };
        if (!result.bytes) throw new Error('Empty media response');
        controller.signal.throwIfAborted();
        await checkParent(root, file, false);
        const handle = await open(file, 'wx', 0o600);
        try {
          await handle.writeFile(result.bytes);
        } catch (e) {
          await handle.close();
          await unlink(file);
          throw e;
        } finally {
          await handle.close();
        }
        return {
          status: 'success',
          code: 'OK',
          retryable: false,
          output: JSON.stringify({ path: path.relative(root, file), bytes: result.bytes.length }),
        };
      } catch (e) {
        const aborted = controller.signal.aborted;
        return {
          status: aborted ? 'aborted' : 'error',
          code: aborted ? 'ABORTED' : 'EXECUTION_ERROR',
          retryable: false,
          output: `${aborted ? 'Cancelled or timed out' : e instanceof Error ? e.message : 'Generation failed'}. ${task ? `Resume with task_id: ${task}; do not resubmit.` : 'Do not automatically repeat a paid request.'}`,
        };
      } finally {
        clearTimeout(timer);
        ctx?.signal?.removeEventListener('abort', abort);
      }
    },
  };
}
export const generateImageTool = mediaTool('image');
export const generateVideoTool = mediaTool('video');
