// 正文路径可点击打开:路径识别(path-tokens)+ 物理行命中(content.pathAt)+ 打开器判定。
//
// 不真的拉起系统程序:openExternal 只在「不存在 / 被拦」分支返回,这两条不会 spawn;
// 可打开分支的 launch 不在此验证(那会弹窗,不适合单测)。
//
// 测试形态:编译到 dist-tests/ 后 node --test。

import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { looksLikePath, scanPathTokens } from '../../src/ui/path-tokens.js';
import { openExternal, stripLineSuffix, isExternalUrl } from '../../src/ui/open-external.js';
import { displayWidth } from '../../src/ui/render.js';
import { renderMarkdown } from '../../src/ui/markdown.js';
import { stripAnsi } from '../../src/ui/render.js';
import * as content from '../../src/ui/content.js';

afterEach(() => content.reset());

describe('looksLikePath', () => {
  it('认盘符、相对路径、Windows 反斜杠、带扩展名相对文件名、URL', () => {
    assert.equal(looksLikePath('C:\\Users\\20251\\Desktop\\AI数学会战'), true);
    assert.equal(looksLikePath('C:/Users/x/a.docx'), true);
    assert.equal(looksLikePath('src/ui/content.ts'), true);
    assert.equal(looksLikePath('./design-notes/'), true);
    assert.equal(looksLikePath('~/notes.md'), true);
    assert.equal(looksLikePath('报告.docx'), true);
    assert.equal(looksLikePath('https://example.com/a'), true);
  });

  it('不把普通词、版本号、裸中文误判为路径', () => {
    assert.equal(looksLikePath('and/or'), false);
    assert.equal(looksLikePath('v1.2'), false);
    assert.equal(looksLikePath('完成'), false);
    assert.equal(looksLikePath('TODO'), false);
  });
});

describe('scanPathTokens', () => {
  it('引号包住的中文+空格路径整段命中', () => {
    const line = '已生成到 "C:\\Users\\20251\\Desktop\\AI 数学会战\\报告.docx",请查看';
    const tokens = scanPathTokens(line);
    assert.equal(tokens.length, 1);
    assert.equal(tokens[0].raw, 'C:\\Users\\20251\\Desktop\\AI 数学会战\\报告.docx');
  });

  it('句末中英文标点不吞进路径', () => {
    const tokens = scanPathTokens('见 src/agent/model-turn.ts:312,以及 docs/a.md。');
    assert.deepEqual(
      tokens.map((t) => t.raw),
      ['src/agent/model-turn.ts:312', 'docs/a.md'],
    );
  });
});

describe('content.pathAt', () => {
  it('命中已提交物理行,列区间按显示宽度算(CJK 占 2)', () => {
    const path = 'C:\\Users\\20251\\Desktop\\AI数学会战\\';
    // setLines 直接写已渲染的自洽行(等价 renderMarkdown 的输出)
    content.setLines(['\x1b[2m两份文件已生成:\x1b[0m', `${path}\x1b[0m`]);
    const hit = content.pathAt(1, 0);
    assert.ok(hit, '第二行的路径应命中');
    assert.equal(hit!.raw, path);
    assert.equal(hit!.colStart, 0);
    // CJK 段按 2 列计:显示宽度 ≠ 字符数
    assert.equal(hit!.colEnd, displayWidth(path));
    assert.ok(displayWidth(path) > path.length, '中文目录的显示宽度应大于字符数');
  });

  it('点在路径右端之外不命中', () => {
    const path = 'src/ui/content.ts';
    content.setLines([`${path}\x1b[0m`]);
    assert.equal(content.pathAt(0, displayWidth(path)), null);
  });

  it('普通文本行不命中', () => {
    content.setLines(['这里没有任何文件名\x1b[0m']);
    assert.equal(content.pathAt(0, 0), null);
  });
});

describe('markdown 渲染端到端', () => {
  // 下划线/cyan 由 ui.isTTY 门控,测试进程非 TTY 时为空串,故这里只验证
  // 「渲染后的物理行能反查出路径」——那才是可点性本身;染色样式靠 TTY 下人工确认。
  it('正文路径渲染后仍可被 pathAt 命中,且文本原样保留', () => {
    const lines = renderMarkdown('产物在 desktop/报告.docx 里', 80);
    content.setLines(lines);
    const joined = stripAnsi(lines.join('\n'));
    assert.ok(joined.includes('desktop/报告.docx'), '文本内容原样保留');
    const charIdx = joined.indexOf('desktop/报告.docx');
    // pathAt 收的是显示列(CJK 占 2),不能直接喂字符下标
    const hit = content.pathAt(0, displayWidth(joined.slice(0, charIdx)));
    assert.ok(hit, '渲染后的路径应可命中');
    assert.equal(stripLineSuffix(hit!.raw), 'desktop/报告.docx');
  });

  it('markdown 链接文字点击仍能打开 url(文字即 url 时)', () => {
    const url = 'https://example.com/a';
    const lines = renderMarkdown(`见 [${url}](${url}) 说明`, 80);
    content.setLines(lines);
    const joined = stripAnsi(lines.join('\n'));
    const charIdx = joined.indexOf(url);
    assert.ok(charIdx >= 0, '链接文字应保留');
    const hit = content.pathAt(0, displayWidth(joined.slice(0, charIdx)));
    assert.ok(hit, '链接文字应可命中');
    assert.equal(isExternalUrl(hit!.raw), true);
  });
});

describe('openExternal 判定(不触发打开)', () => {
  it('不存在的路径返回 not-found', () => {
    const r = openExternal('C:\\definitely\\missing\\file-xyz.docx');
    assert.equal(r.ok, false);
    assert.equal(r.ok === false && r.reason, 'not-found');
  });

  it('可执行文件被拦截(不 spawn)', () => {
    // process.execPath 是真实存在的 .exe,用它验证扩展名闸门
    const r = openExternal(process.execPath);
    assert.equal(r.ok, false);
    assert.equal(r.ok === false && r.reason, 'blocked');
  });

  it('剥掉 :行:列 后缀,URL 不受影响', () => {
    assert.equal(stripLineSuffix('src/a.ts:12:5'), 'src/a.ts');
    assert.equal(stripLineSuffix('src/a.ts:12'), 'src/a.ts');
    assert.equal(stripLineSuffix('https://a.test/x:8'), 'https://a.test/x:8');
    assert.equal(isExternalUrl('https://a.test'), true);
    assert.equal(isExternalUrl('C:\\a'), false);
  });
});
