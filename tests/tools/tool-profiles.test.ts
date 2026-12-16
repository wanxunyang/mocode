/**
 * Legacy 静态 profile 兼容层测试：官方 TUI/stdio 直接用 registry 全量 − env gate；
 * 这里仅锁定未迁移嵌入调用仍依赖的 profile/env fallback，并确保用户命令树不再暴露 /profile。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  PROFILE_NAMES,
  TOOL_GROUPS,
  getProfileToolNames,
  profileHasGroup,
  isProfileName,
} from '../../src/config/profiles.js';
import {
  getActiveProfile,
  setActiveProfile,
  isMemoryEnabled,
  isComputerUseEnabled,
  isFrontendToolsEnabled,
  isSubAgentEnabled,
} from '../../src/config/index.js';
import { getProfileDisabledTools, getPlanDisabledTools, getRuntimeDisabledTools } from '../../src/tools/constants.js';
import '../../src/tools/builtins/index.js';
import { refreshChatTools, chatTools, planChatTools } from '../../src/llm/index.js';
import { buildSlashCommands, knownCommandNames } from '../../src/repl/commands.js';

const OVERRIDE_ENVS = [
  'MEMORY_ENABLED',
  'MOCODE_FRONTEND_TOOLS_ENABLED',
  'MOCODE_COMPUTER_USE_ENABLED',
  'MOCODE_SUBAGENT_ENABLED',
];

/** 清掉四个旧开关 env(派生查询运行时读),返回恢复函数。 */
function clearOverrideEnvs(): () => void {
  const saved = new Map<string, string | undefined>();
  for (const k of OVERRIDE_ENVS) {
    saved.set(k, process.env[k]);
    delete process.env[k];
  }
  return () => {
    for (const [k, v] of saved) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };
}

const ALL_KNOWN_TOOLS = new Set(Object.values(TOOL_GROUPS).flat());

test('profiles: 预置 5 模式,coding 默认含 web(无 frontend/computer/memory/subagent)', () => {
  assert.deepEqual(PROFILE_NAMES, ['coding', 'frontend', 'computer-use', 'research', 'full']);
  const coding = getProfileToolNames('coding');
  // 核心读写 + agent-meta + web 全在
  assert.ok(
    coding.has('read_file') && coding.has('write_file') && coding.has('run_command') && coding.has('edit_file'),
  );
  assert.ok(coding.has('plan_update') && coding.has('ask_human'));
  assert.ok(coding.has('web_search') && coding.has('web_fetch'));
  assert.equal(coding.size, 13);
  // 图片读取已并入 read_file(魔数嗅探分流,view_image 已移除):coding 必含 read_file
  assert.ok(coding.has('read_file'));
  assert.ok(!coding.has('view_image'), 'view_image 已并入 read_file,不应再独立存在');
  // 省 token/权限面:不装浏览器自动化、桌面、记忆、子代理，以及 extras 按需簇
  for (const t of ['browser', 'screenshot', 'computer', 'memory_search', 'sub-agent', 'dev_server', 'render_ui']) {
    assert.ok(!coding.has(t), `coding should not include ${t}`);
  }
});

test('profiles: full 模式 = 全部已知工具;research 只读(无写盘/命令)', () => {
  const full = getProfileToolNames('full');
  for (const t of ALL_KNOWN_TOOLS) assert.ok(full.has(t), `full should include ${t}`);
  const research = getProfileToolNames('research');
  for (const t of ['write_file', 'edit_file', 'run_command']) assert.ok(!research.has(t));
  assert.ok(research.has('web_search') && research.has('memory') && research.has('read_file'));
});

test('profiles: isProfileName 校验;profileHasGroup 派生簇归属', () => {
  assert.ok(isProfileName('coding') && isProfileName('full'));
  assert.ok(!isProfileName('nope') && !isProfileName(42));
  assert.ok(profileHasGroup('coding', 'web'));
  assert.ok(profileHasGroup('computer-use', 'computer'));
  assert.ok(!profileHasGroup('computer-use', 'memory'));
  assert.ok(profileHasGroup('frontend', 'frontend') && profileHasGroup('frontend', 'web'));
});

test('config 派生开关:随 setActiveProfile 切换', () => {
  const restore = clearOverrideEnvs();
  try {
    const prev = getActiveProfile();
    setActiveProfile('coding');
    assert.equal(isMemoryEnabled(), false);
    assert.equal(isComputerUseEnabled(), false);
    assert.equal(isFrontendToolsEnabled(), false);
    assert.equal(isSubAgentEnabled(), false);
    setActiveProfile('computer-use');
    assert.equal(isComputerUseEnabled(), true);
    assert.equal(isMemoryEnabled(), false);
    setActiveProfile('research');
    assert.equal(isMemoryEnabled(), true);
    assert.equal(isComputerUseEnabled(), false);
    setActiveProfile('full');
    assert.ok(isMemoryEnabled() && isComputerUseEnabled() && isFrontendToolsEnabled() && isSubAgentEnabled());
    setActiveProfile(prev);
  } finally {
    restore();
  }
});

test('config 派生开关:旧 env 显式设置时覆盖模式推导', () => {
  const restore = clearOverrideEnvs();
  try {
    const prev = getActiveProfile();
    setActiveProfile('coding');
    process.env.MEMORY_ENABLED = 'true';
    assert.equal(isMemoryEnabled(), true); // env 覆盖 coding 模式
    process.env.MOCODE_COMPUTER_USE_ENABLED = 'false';
    setActiveProfile('computer-use');
    assert.equal(isComputerUseEnabled(), false); // env=false 盖掉模式含簇
    delete process.env.MOCODE_COMPUTER_USE_ENABLED;
    assert.equal(isComputerUseEnabled(), true); // 删 env 后回落模式推导
    setActiveProfile(prev);
  } finally {
    restore();
  }
});

test('getProfileDisabledTools: coding 屏蔽非默认簇;full 不屏蔽任何已知工具', () => {
  const restore = clearOverrideEnvs();
  try {
    const prev = getActiveProfile();
    setActiveProfile('coding');
    const disabled = getProfileDisabledTools();
    for (const t of [
      'browser',
      'screenshot',
      'computer',
      'memory',
      'sub-agent',
      'dev_server',
      'render_ui',
      'arena',
      'message_bus',
    ]) {
      assert.ok(disabled.has(t), `coding should disable ${t}`);
    }
    assert.ok(!disabled.has('read_file') && !disabled.has('write_file'));
    assert.ok(!disabled.has('web_search') && !disabled.has('web_fetch'));
    setActiveProfile('full');
    const fullDisabled = getProfileDisabledTools();
    for (const t of ALL_KNOWN_TOOLS) {
      const onDemand = [
        'browser',
        'screenshot',
        'computer',
        'run_flow',
        'sub-agent',
        'memory',
        'session_search',
        'dev_server',
        'render_ui',
        'arena',
        'message_bus',
      ].includes(t);
      if (onDemand)
        assert.ok(fullDisabled.has(t), `full still hides on-demand tool ${t} until add_tool_groups activates it`);
      else assert.ok(!fullDisabled.has(t), `full should not disable ${t}`);
    }
    setActiveProfile(prev);
  } finally {
    restore();
  }
});

test('getProfileDisabledTools 与派生开关 reconcile:env 覆盖一致', () => {
  const restore = clearOverrideEnvs();
  try {
    const prev = getActiveProfile();
    setActiveProfile('coding');
    process.env.MEMORY_ENABLED = 'true';
    const disabled = getProfileDisabledTools();
    // memory 已改为按需簇：env=true 只解除硬否决，不再让它默认常驻。
    assert.ok(disabled.has('memory'), 'memory stays hidden until add_tool_groups activates it');
    assert.ok(!getRuntimeDisabledTools(['memory']).has('memory'), 'activated memory is exposed when env=true');
    setActiveProfile(prev);
  } finally {
    restore();
  }
});

test('getRuntimeDisabledTools: 并入 profile 屏蔽集;getPlanDisabledTools 按 memory 开关增减', () => {
  const restore = clearOverrideEnvs();
  try {
    const prev = getActiveProfile();
    setActiveProfile('coding');
    const rt = getRuntimeDisabledTools();
    assert.ok(
      rt.has('computer') &&
        rt.has('browser') &&
        rt.has('memory') &&
        rt.has('sub-agent') &&
        rt.has('dev_server') &&
        rt.has('render_ui') &&
        rt.has('arena') &&
        rt.has('message_bus'),
    );
    assert.ok(!rt.has('write_file') && !rt.has('web_search'), 'coding auto 下 write_file/web_search 不该被运行时屏蔽');
    // add_tool_groups 激活后只放行被激活的按需工具，未激活的仍禁用。
    const activated = getRuntimeDisabledTools(['browser']);
    assert.ok(!activated.has('browser'), 'activated browser should be exposed');
    assert.ok(activated.has('computer') && activated.has('sub-agent'));
    // 默认 profile=coding 且 MEMORY_ENABLED 未设 → memory 是硬否决，激活也放不出来。
    assert.ok(getRuntimeDisabledTools(['memory']).has('memory'), 'memory is hard-disabled when MEMORY_ENABLED is off');
    // extras 无 env gate，激活即可用。
    const extras = getRuntimeDisabledTools(['dev_server', 'render_ui', 'arena', 'message_bus']);
    assert.ok(
      !extras.has('dev_server') && !extras.has('render_ui') && !extras.has('arena') && !extras.has('message_bus'),
    );
    // plan:memory off 时写工具名不在屏蔽集(死名字清理)
    const planOff = getPlanDisabledTools();
    assert.ok(!planOff.has('memory'));
    assert.ok(planOff.has('write_file') && planOff.has('computer'));
    setActiveProfile('research'); // memory on
    const planOn = getPlanDisabledTools();
    assert.ok(planOn.has('memory'));
    setActiveProfile(prev);
  } finally {
    restore();
  }
});

test('refreshChatTools: 按当前 profile 过滤模型可见工具;plan 再叠 plan 屏蔽集', () => {
  const restore = clearOverrideEnvs();
  try {
    const prev = getActiveProfile();
    setActiveProfile('coding');
    refreshChatTools();
    const names = chatTools.map((t) => t.function.name);
    assert.ok(
      names.includes('read_file') &&
        names.includes('write_file') &&
        names.includes('web_search') &&
        names.includes('web_fetch'),
    );
    assert.ok(!names.includes('view_image'), 'view_image 已并入 read_file');
    for (const t of ['browser', 'computer', 'memory', 'sub-agent']) {
      assert.ok(!names.includes(t), `coding chatTools should not include ${t}`);
    }
    setActiveProfile('full');
    refreshChatTools();
    const fullNames = chatTools.map((t) => t.function.name);
    assert.ok(fullNames.includes('web_search'));
    // 按需簇（frontend/computer/subagent/memory/extras）默认不进工具面，由 add_tool_groups 在本会话激活。
    for (const t of [
      'browser',
      'computer',
      'sub-agent',
      'memory',
      'session_search',
      'dev_server',
      'render_ui',
      'arena',
      'message_bus',
    ]) {
      assert.ok(!fullNames.includes(t), `full chatTools should not include on-demand ${t}`);
    }
    // plan 模式:full 下仍剔除写盘/命令/computer/sub-agent 等。
    const planNames = planChatTools.map((t) => t.function.name);
    for (const t of ['write_file', 'edit_file', 'run_command', 'computer', 'sub-agent']) {
      assert.ok(!planNames.includes(t), `planChatTools should not include ${t}`);
    }
    assert.ok(planNames.includes('read_file') && planNames.includes('web_search'));
    setActiveProfile(prev);
    refreshChatTools();
  } finally {
    restore();
  }
});

test('/profile 不再出现在 slash menu 或命令纠错候选中', () => {
  assert.ok(!buildSlashCommands().some((command) => command.name === '/profile'));
  assert.ok(!knownCommandNames().includes('/profile'));
});
