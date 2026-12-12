// 把桌面渲染核心打成手机共享 bundle（单一事实源，不复制第二份实现）。
// 产物：packages/mobile-app/web/shared/conversation.js + conversation.css
// CSS 直接从桌面 tokens.css / style.css 抽取消息/工具/markdown/diff 相关规则。
import { build } from 'esbuild';
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const appRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const repo = path.resolve(appRoot, '..', '..');
const outDir = path.join(repo, 'packages', 'mobile-app', 'web', 'shared');
mkdirSync(outDir, { recursive: true });

await build({
  entryPoints: [path.join(appRoot, 'src', 'renderer', 'mobile-shared.ts')],
  bundle: true,
  format: 'iife',
  globalName: 'MoCodeRender',
  platform: 'browser',
  target: ['es2020'],
  outfile: path.join(outDir, 'conversation.js'),
  minify: true,
  legalComments: 'none',
});

// tokens.css 原样带走（去掉打包字体 @font-face —— 手机没有那些 woff2，落系统字体）。
const tokens = readFileSync(path.join(appRoot, 'src', 'renderer', 'tokens.css'), 'utf8')
  .replace(/@font-face\s*\{[^}]*url\("fonts\/[^}]*\}[\s]*/g, '');

// style.css 抽取消息区相关规则：按顶层块切，选择器命中白名单前缀就保留。
const style = readFileSync(path.join(appRoot, 'src', 'renderer', 'style.css'), 'utf8');
const KEEP = /(^|[\s,>+~])(\.message|\.text-block|\.tool-|\.md-|\.diff-|\.thread-notice|\.user-message|\.app-avatar|\.message-process|details\.tool|\.changes-bar|\.message-changes|\.message-error|\.message-suggestions)/;
const blocks = [];
let depth = 0;
let start = 0;
let buffer = '';
const rules = [];
// 粗粒度顶层切块：跟踪花括号深度，深度归零即一条顶层规则（含 @media 等嵌套块）。
for (let i = 0; i < style.length; i += 1) {
  const ch = style[i];
  buffer += ch;
  if (ch === '{') depth += 1;
  else if (ch === '}') {
    depth -= 1;
    if (depth === 0) {
      const header = buffer.slice(0, buffer.indexOf('{')).trim();
      if (header.startsWith('@media') || header.startsWith('@supports')) {
        // 嵌套块：内部规则再按同一白名单过滤。
        const inner = buffer.slice(buffer.indexOf('{') + 1, buffer.lastIndexOf('}'));
        const keptInner = inner.split(/(?<=\})\s*(?=[^{}]+\{)/).filter((rule) => KEEP.test(rule.slice(0, rule.indexOf('{'))));
        if (keptInner.length) rules.push(`${header} {\n${keptInner.join('\n')}\n}`);
      } else if (!header.startsWith('@') && KEEP.test(header)) {
        rules.push(buffer.trim());
      } else if (header.startsWith('@keyframes') && /msg-in|caret-blink|plan-in|tool-pulse|spin/.test(header)) {
        rules.push(buffer.trim());
      }
      buffer = '';
      start = i + 1;
    }
  }
}
void blocks; void start;

// 手机侧的基础排版兜底（桌面 body 级规则不在白名单里）。
const base = `
html, body { margin: 0; }
body { font-family: var(--font-sans); color: var(--text-strong); background: var(--surface-content); }
.app-avatar-fallback { display: inline-flex; align-items: center; justify-content: center; width: 24px; height: 24px; border-radius: 7px; background: linear-gradient(135deg, #ff7a3d, #e0561f); color: #fff; font-size: 13px; font-weight: 600; }
.icon { width: 16px; height: 16px; }
`;

writeFileSync(path.join(outDir, 'conversation.css'), `${tokens}\n${rules.join('\n\n')}\n${base}\n`);
console.log(`[build-mobile-shared] ${outDir} (rules: ${rules.length})`);