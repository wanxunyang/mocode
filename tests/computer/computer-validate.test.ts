/**
 * computer 工具 schema 校验单测(validateComputerArgs,纯函数,不碰屏幕/注入)。
 * 覆盖:未知动作、缺坐标/region、scroll/wait 边界、合法动作全通过。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { shouldUseClickPattern, validateComputerArgs } from '../../src/tools/builtins/computer.js';

test('validateComputerArgs: 未知动作报错并列出合法动作', () => {
  const err = validateComputerArgs({ action: 'explode' });
  assert.ok(err);
  assert.match(err!, /unknown action "explode"/);
  assert.match(err!, /screenshot/);
});

test('validateComputerArgs: 需要坐标的动作缺 coordinate 报错', () => {
  for (const action of ['left_click', 'mouse_move', 'scroll', 'left_click_drag']) {
    const err = validateComputerArgs({ action });
    assert.ok(err, `${action} should require coordinate`);
    assert.match(err!, /requires coordinate/);
  }
});

test('validateComputerArgs: 坐标必须是 norm1000 的 [x, y] 整数对', () => {
  // 越界
  assert.ok(validateComputerArgs({ action: 'left_click', coordinate: [1001, 500] }));
  assert.ok(validateComputerArgs({ action: 'left_click', coordinate: [-1, 500] }));
  // 长度错
  assert.ok(validateComputerArgs({ action: 'left_click', coordinate: [500] }));
  assert.ok(validateComputerArgs({ action: 'left_click', coordinate: [500, 500, 500] }));
  // 非数字
  assert.ok(validateComputerArgs({ action: 'left_click', coordinate: ['a', 500] }));
  // 合法
  assert.equal(validateComputerArgs({ action: 'left_click', coordinate: [500, 500] }), null);
  assert.equal(validateComputerArgs({ action: 'left_click', coordinate: [0, 0] }), null);
  assert.equal(validateComputerArgs({ action: 'left_click', coordinate: [1000, 1000] }), null);
});

test('validateComputerArgs: zoom 需要合法 region,w/h > 0', () => {
  assert.ok(validateComputerArgs({ action: 'zoom' }));
  assert.ok(validateComputerArgs({ action: 'zoom', region: [0, 0, 100] })); // 长度 3
  assert.ok(validateComputerArgs({ action: 'zoom', region: [0, 0, 0, 100] })); // w=0
  assert.ok(validateComputerArgs({ action: 'zoom', region: [0, 0, 100, -5] })); // h<0
  assert.equal(validateComputerArgs({ action: 'zoom', region: [100, 100, 200, 150] }), null);
});

test('validateComputerArgs: left_click_drag 需要 coordinate_to', () => {
  assert.ok(validateComputerArgs({ action: 'left_click_drag', coordinate: [100, 100] }));
  assert.equal(
    validateComputerArgs({ action: 'left_click_drag', coordinate: [100, 100], coordinate_to: [200, 200] }),
    null,
  );
});

test('validateComputerArgs: type/key 需要非空 text', () => {
  assert.ok(validateComputerArgs({ action: 'type' }));
  assert.ok(validateComputerArgs({ action: 'type', text: '' }));
  assert.ok(validateComputerArgs({ action: 'key' }));
  assert.equal(validateComputerArgs({ action: 'type', text: 'hello' }), null);
  assert.equal(validateComputerArgs({ action: 'key', text: 'ctrl+s' }), null);
});

test('validateComputerArgs: scroll 需要合法方向与 1-10 的整数 amount', () => {
  assert.ok(validateComputerArgs({ action: 'scroll', coordinate: [100, 100] })); // 缺方向
  assert.ok(validateComputerArgs({ action: 'scroll', coordinate: [100, 100], scroll_direction: 'diagonal' }));
  assert.ok(
    validateComputerArgs({ action: 'scroll', coordinate: [100, 100], scroll_direction: 'up', scroll_amount: 0 }),
  );
  assert.ok(
    validateComputerArgs({ action: 'scroll', coordinate: [100, 100], scroll_direction: 'up', scroll_amount: 11 }),
  );
  assert.ok(
    validateComputerArgs({ action: 'scroll', coordinate: [100, 100], scroll_direction: 'up', scroll_amount: 2.5 }),
  );
  // amount 缺省默认 3,合法
  assert.equal(validateComputerArgs({ action: 'scroll', coordinate: [100, 100], scroll_direction: 'up' }), null);
  assert.equal(
    validateComputerArgs({ action: 'scroll', coordinate: [100, 100], scroll_direction: 'down', scroll_amount: 5 }),
    null,
  );
});

test('validateComputerArgs: wait 需要 1-10000 的整数 duration_ms', () => {
  assert.ok(validateComputerArgs({ action: 'wait' }));
  assert.ok(validateComputerArgs({ action: 'wait', duration_ms: 0 }));
  assert.ok(validateComputerArgs({ action: 'wait', duration_ms: 10001 }));
  assert.ok(validateComputerArgs({ action: 'wait', duration_ms: 1.5 }));
  assert.equal(validateComputerArgs({ action: 'wait', duration_ms: 1000 }), null);
});

test('validateComputerArgs: 无坐标要求的动作(截图/光标位置)直接通过', () => {
  assert.equal(validateComputerArgs({ action: 'screenshot' }), null);
  assert.equal(validateComputerArgs({ action: 'screenshot', target: 'all' }), null);
  assert.equal(validateComputerArgs({ action: 'cursor_position' }), null);
});

test('validateComputerArgs: P1 元素动作(inspect/click_element/set_value)', () => {
  assert.equal(validateComputerArgs({ action: 'inspect' }), null);
  assert.equal(validateComputerArgs({ action: 'inspect', max_nodes: 50 }), null);
  assert.ok(validateComputerArgs({ action: 'inspect', max_nodes: 0 }));
  assert.ok(validateComputerArgs({ action: 'inspect', max_nodes: 301 }));

  assert.match(validateComputerArgs({ action: 'click_element' })!, /requires ref/);
  assert.ok(validateComputerArgs({ action: 'click_element', ref: '12' }));
  assert.equal(validateComputerArgs({ action: 'click_element', ref: 'e12' }), null);
  assert.ok(validateComputerArgs({ action: 'click_element', ref: 'e1', click_count: 4 }));
  assert.ok(validateComputerArgs({ action: 'click_element', ref: 'e1', via: 'keys' }));
  assert.equal(validateComputerArgs({ action: 'click_element', ref: 'e1', via: 'pattern', button: 'right' }), null);

  assert.ok(validateComputerArgs({ action: 'set_value', ref: 'e1' }));
  assert.equal(validateComputerArgs({ action: 'set_value', ref: 'e1', text: '' }), null);
  assert.ok(validateComputerArgs({ action: 'set_value', ref: 'e1', text: 'x', via: 'mouse' }));
});

test('click_element: 默认单击优先 UIA，显式鼠标与多击保留鼠标语义', () => {
  assert.equal(shouldUseClickPattern(undefined, undefined, undefined, ['invoke']), true);
  assert.equal(shouldUseClickPattern(undefined, 'left', 1, ['toggle']), true);
  assert.equal(shouldUseClickPattern(undefined, 'right', 1, ['invoke']), false);
  assert.equal(shouldUseClickPattern(undefined, 'left', 2, ['invoke']), false);
  assert.equal(shouldUseClickPattern('mouse', 'left', 1, ['invoke']), false);
  assert.equal(shouldUseClickPattern('pattern', 'right', 1, ['invoke']), true);
  assert.equal(shouldUseClickPattern(undefined, 'left', 1, []), false);
});

test('validateComputerArgs: P2 wait_until 条件与超时', () => {
  assert.match(validateComputerArgs({ action: 'wait_until' })!, /condition/);
  assert.ok(validateComputerArgs({ action: 'wait_until', condition: { kind: 'bogus' } }));
  assert.equal(validateComputerArgs({ action: 'wait_until', condition: { kind: 'stable' } }), null);
  assert.equal(validateComputerArgs({ action: 'wait_until', condition: { kind: 'changed' }, timeout_ms: 5000 }), null);
  assert.ok(validateComputerArgs({ action: 'wait_until', condition: { kind: 'stable', frames: 9 } }));
  assert.ok(validateComputerArgs({ action: 'wait_until', condition: { kind: 'stable' }, timeout_ms: 100 }));
  assert.ok(validateComputerArgs({ action: 'wait_until', condition: { kind: 'stable' }, timeout_ms: 30001 }));
  // element_*:ref 与 selector_text 必须二选一
  assert.ok(validateComputerArgs({ action: 'wait_until', condition: { kind: 'element_present' } }));
  assert.ok(
    validateComputerArgs({
      action: 'wait_until',
      condition: { kind: 'element_present', ref: 'e1', selector_text: '"OK"' },
    }),
  );
  assert.equal(validateComputerArgs({ action: 'wait_until', condition: { kind: 'element_present', ref: 'e1' } }), null);
  assert.equal(
    validateComputerArgs({
      action: 'wait_until',
      condition: { kind: 'element_absent', selector_text: 'Button:"确定"' },
    }),
    null,
  );
  assert.ok(validateComputerArgs({ action: 'wait_until', condition: { kind: 'element_absent', selector_text: 'OK' } }));
});

test('validateComputerArgs: P2 type.method 取值', () => {
  assert.equal(validateComputerArgs({ action: 'type', text: 'hi' }), null);
  for (const method of ['auto', 'keys', 'paste']) {
    assert.equal(validateComputerArgs({ action: 'type', text: 'hi', method }), null);
  }
  assert.match(validateComputerArgs({ action: 'type', text: 'hi', method: 'clipboard' })!, /auto\|keys\|paste/);
});

test('validateComputerArgs: P3 窗口作用域参数', () => {
  // list_windows 无需参数
  assert.equal(validateComputerArgs({ action: 'list_windows' }), null);
  // focus_window 必须给 window 或 title_regex
  assert.match(validateComputerArgs({ action: 'focus_window' })!, /requires window/);
  assert.equal(validateComputerArgs({ action: 'focus_window', window: 'w3' }), null);
  assert.equal(validateComputerArgs({ action: 'focus_window', title_regex: 'Notepad', move_to_primary: true }), null);
  // window 必须是 wN;title_regex 非空;二者互斥
  assert.ok(validateComputerArgs({ action: 'focus_window', window: '3' }));
  assert.ok(validateComputerArgs({ action: 'focus_window', window: 'w' }));
  assert.ok(validateComputerArgs({ action: 'focus_window', title_regex: '' }));
  assert.match(validateComputerArgs({ action: 'focus_window', window: 'w1', title_regex: 'x' })!, /not both/);
  // move_to_primary 必须是布尔
  assert.ok(validateComputerArgs({ action: 'focus_window', window: 'w1', move_to_primary: 'yes' }));
  // inspect / screenshot 可带窗口作用域
  assert.equal(validateComputerArgs({ action: 'inspect', window: 'w2' }), null);
  assert.equal(validateComputerArgs({ action: 'screenshot', title_regex: 'Notepad' }), null);
  assert.ok(validateComputerArgs({ action: 'inspect', window: 'bogus' }));
});
