import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';

// 只运行生产脚本的判断部分；模拟窗口、控件和光标，不加载 UIA 或调用 user32。
test('UIA rejects PID, control and hit-test drift before clicking', { skip: process.platform !== 'win32' }, () => {
  const source = readFileSync('src/runtime/uia-service.ts', 'utf8');
  const block = (start: string, end: string) => {
    const lines = source.split(/\r?\n/);
    const from = lines.findIndex((line) => line.includes(start));
    const to = lines.findIndex((line, i) => i > from && line.includes(end));
    assert.ok(from >= 0 && to > from);
    return lines
      .slice(from, to)
      .map((line) => line.trim().slice(1, -2))
      .join('\n');
  };
  const script = `
$ErrorActionPreference = 'Stop'
class MoUia {
  static [int] Pid([int]$h) { return 123 }
  static [bool] HitsWindow([int]$h, [int]$x, [int]$y, [bool]$cursor) {
    return ($h -eq 7 -and $x -eq 15 -and $y -eq 25 -and !$cursor)
  }
}
function Clip-Name($s) { return $s }
function Check($hwnd, $req) {
  $el = @{ Current = @{Name='Save'; AutomationId='ok'; ClassName='Button'} }
  $resp = @{ rect = @{ x=10; y=20; w=9; h=10 } }
  ${block('if ($null -ne $req.expectName', 'switch ([string]$req.kind)')}
  ${block('if ($req.hitTest)', '$resp.ok = $true')}
}
$base = @{expectPid=123; expectName='Save'; expectClassName='Button'; expectAutomationId='ok'; hitTest='center'}
Check 7 $base
foreach ($key in @('expectPid','expectName','expectAutomationId','expectClassName','hitTest','window')) {
  $req = $base.Clone()
  $req[$key] = 'cursor'
  $h = 7
  if ($key -eq 'expectPid') { $req.expectPid = 456 }
  if ($key -eq 'window') { $h = 8 }
  try { Check $h $req; throw "accepted drift: $key" } catch { if ($_.Exception.Message -notlike 'ELEMENT_GONE:*') { throw } }
}
Write-Output 'rejected all six'
`;
  const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /rejected all six/);
});
