import type { ToolRouteGroupName } from '../config/profiles.js';
import { findSkill } from '../skills/index.js';

/** 用户选中的引用补充本轮路由，实际调用仍走工具策略和权限检查。 */
export function composerReferenceRoute(prompt: string, toolNames: ReadonlySet<string>, planMode: boolean) {
  const groups = new Set<ToolRouteGroupName>();
  const hints = new Set<string>();
  for (const match of prompt.matchAll(/(?:^|\s)@(skill|mcp):("(?:[^"\\]|\\.)*"|[\w.-]+)(?=\s|$)/g)) {
    const [, kind, token] = match;
    let name = token!;
    if (name.startsWith('"')) {
      try {
        name = JSON.parse(name) as string;
      } catch {
        continue;
      }
    }
    if (kind === 'mcp') {
      const tool = 'mcp__' + name;
      if (!planMode && toolNames.has(tool)) {
        groups.add('mcp');
        hints.add('Use the user-referenced MCP tool ' + tool + ' if exposed.');
      }
      continue;
    }
    const skill = findSkill(name);
    if (!skill || (planMode && skill.context === 'fork')) continue;
    const tool = skill.context === 'fork' ? 'run_skill' : 'use_skill';
    if (tool === 'run_skill') groups.add('orchestration');
    hints.add(
      'For the user-referenced Skill ' + JSON.stringify(skill.name) + ', call ' + tool + ' with its name if exposed.',
    );
  }
  return { groups: [...groups], hint: [...hints].join(' ') };
}
