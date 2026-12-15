import { mkdir, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { jailResolve } from '../../sandbox/index.js';
import type { Tool, ToolOutcome } from '../types.js';

/** 单次预览的 HTML 上限：与 read_file 的展示窗口同档，避免模型把巨量页面塞进上下文与 IPC。 */
const MAX_HTML_CHARS = 200_000;

function invalid(message: string): ToolOutcome {
  return { status: 'error', code: 'INVALID_ARGUMENTS', retryable: false, output: `错误:${message}` };
}

/**
 * render_ui：让模型把 HTML（可带 Tailwind CDN / 内联样式 / 脚本）直接渲染成应用内预览。
 *
 * 仿 openui 的「描述 UI → 实时预览」形态，但不引入 Python 后端与 React 前端：
 * 模型自己写 HTML，工具只把它落到 `.mocode/previews/` 并回给界面。
 * 预览落在 `.mocode/` 下（内部工作文件），不走 ChangeSet——它不是用户代码改动，
 * 也不该出现在「改动」面板 / rollback 里（与 screenshot 的 `.mocode/screenshots/` 同口径）。
 */
export const renderUiTool: Tool = {
  name: 'render_ui',
  description:
    'Render a UI preview inside the app: pass a complete, self-contained HTML document ' +
    '(HTML + inline CSS, or Tailwind via <script src="https://cdn.tailwindcss.com"></script>) ' +
    'and the app shows it live in a sandboxed iframe. Use this to prototype or show UI to the user ' +
    'instead of dumping HTML into chat. The preview is saved under .mocode/previews/ so it can be ' +
    'reopened from the side panel. For real project files use write_file/edit_file instead.',
  risk: 'safe',
  parameters: {
    type: 'object',
    properties: {
      html: {
        type: 'string',
        description:
          'Complete HTML document or fragment. A full document keeps your <head>/<style>/<script>; ' +
          'a fragment is wrapped in a minimal html/body document with utf-8 meta.',
      },
      title: { type: 'string', description: 'Optional short title shown on the tool card.' },
    },
    required: ['html'],
    additionalProperties: false,
  },
  async execute(args): Promise<ToolOutcome> {
    const raw = String(args.html ?? '').trim();
    if (!raw) return invalid('html 不能为空。');
    if (raw.length > MAX_HTML_CHARS) {
      return invalid(`html 过长(${raw.length} 字符,上限 ${MAX_HTML_CHARS})——精简后再试。`);
    }
    const html = /<html[\s>]/i.test(raw)
      ? raw
      : '<!doctype html>\n<html lang="zh-CN">\n<head>\n<meta charset="utf-8" />\n' +
        '<meta name="viewport" content="width=device-width, initial-scale=1" />\n</head>\n<body>\n' +
        `${raw}\n</body>\n</html>\n`;

    // 固定落在 .mocode/previews/，不开放任意 path：既避开越界写入与记忆状态文件，
    // 也保证「内部预览产物」与用户项目文件泾渭分明。
    const relative = `.mocode/previews/ui-${new Date().toISOString().replace(/[:.]/g, '-')}.html`;
    try {
      const absolute = jailResolve(relative);
      await mkdir(dirname(absolute), { recursive: true });
      await writeFile(absolute, html, 'utf8');
    } catch (error) {
      return {
        status: 'error',
        code: 'EXECUTION_ERROR',
        retryable: false,
        output: `错误:写入 UI 预览失败: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
    const title = typeof args.title === 'string' && args.title.trim() ? args.title.trim() : '';
    return {
      status: 'success',
      code: 'OK',
      retryable: false,
      output:
        `已生成 UI 预览${title ? `「${title}」` : ''}: ${relative} (${html.length} 字符)。` +
        '应用内工具卡与右侧面板可直接预览。',
    };
  },
};
