// 端到端验证：用真实打包产物 + 真实 Win32 窗口移动，连续驱动 WM_NCCALCSIZE。
//
// 为什么这样测：崩溃发生在原生窗口过程回调里（0xc000041d），只有真实窗口 + 真实的
// 窗口位置变化才会走到那条路径。伪造对象或单元测试都碰不到它。
//
// 用法：node verify-drag.mjs <exe路径> <临时 userData 目录>
import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';

const exe = process.argv[2];
const userData = process.argv[3] ?? mkdtempSync(path.join(os.tmpdir(), 'mocode-drag-'));
const log = (...parts) => console.log('[verify-drag]', ...parts);

const child = spawn(exe, [`--user-data-dir=${userData}`], {
  detached: false,
  stdio: 'ignore',
  windowsHide: false,
});
log(`启动 PID=${child.pid} userData=${userData}`);

/** 等窗口出现（按进程 ID 找顶层窗口）。 */
function findWindow(pid, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const out = execFileSync('powershell', ['-NoProfile', '-Command', `
      Add-Type @"
        using System;
        using System.Runtime.InteropServices;
        public class W {
          [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr p);
          [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
          [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
          public delegate bool EnumProc(IntPtr h, IntPtr p);
        }
"@
      $found = 0
      [W]::EnumWindows({ param($h,$p)
        $procId = 0
        [W]::GetWindowThreadProcessId($h, [ref]$procId) | Out-Null
        if ($procId -eq ${pid} -and [W]::IsWindowVisible($h)) { $script:found = $h.ToInt64() }
        return $true
      }, [IntPtr]::Zero) | Out-Null
      Write-Output $found
    `], { encoding: 'utf8' }).trim();
    if (out && out !== '0') return out;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 400);
  }
  return null;
}

const hwnd = findWindow(child.pid, 30_000);
if (!hwnd) {
  log('失败：30s 内没等到主窗口');
  try { child.kill(); } catch { /* 已退出 */ }
  process.exit(1);
}
log(`窗口句柄 ${hwnd}，开始连续移动 300 次`);

/** 连续 SetWindowPos：每次都会让 Windows 重算非客户区，正是崩溃路径。 */
const moveReport = execFileSync('powershell', ['-NoProfile', '-Command', `
  Add-Type @"
    using System;
    using System.Runtime.InteropServices;
    public class M {
      [DllImport("user32.dll", SetLastError=true)] public static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int cx, int cy, uint flags);
      [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr h);
      [DllImport("user32.dll")] public static extern int GetSystemMetrics(int i);
    }
"@
  $h = [IntPtr]${hwnd}
  $sw = [System.Diagnostics.Stopwatch]::StartNew()
  $ok = 0
  for ($i = 0; $i -lt 300; $i++) {
    if (-not [M]::IsWindow($h)) { Write-Output "WINDOW_GONE at step $i"; exit 2 }
    $w = 1000 + ($i % 5) * 10
    $hh = 700 + ($i % 3) * 10
    # SWP_NOZORDER(4) | SWP_NOACTIVATE(16)
    if ([M]::SetWindowPos($h, [IntPtr]::Zero, 200 + ($i % 240), 150 + ($i % 90), $w, $hh, 20)) { $ok++ }
  }
  "moved=$ok elapsed_ms=$($sw.ElapsedMilliseconds) still_alive=$([M]::IsWindow($h))"
`], { encoding: 'utf8', timeout: 120_000 }).trim();
log(moveReport);

const alive = child.exitCode === null && child.signalCode === null;
log(`应用进程还在？${alive}`);

const crashLog = path.join(userData, 'crash.log');
const crashText = existsSync(crashLog) ? readFileSync(crashLog, 'utf8').trim() : '';
log(`crash.log: ${crashText || '(无)'}`);

// 收口：结束这个临时实例，删掉它的 userData（不影响用户正在用的那份）。
try { child.kill(); } catch { /* 已退出 */ }
await new Promise((r) => setTimeout(r, 1500));
try { rmSync(userData, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }); } catch { /* 句柄稍后释放 */ }

const pass = alive && !crashText.includes('window-frame-fix');
console.log(pass ? '[verify-drag] PASS' : '[verify-drag] FAIL');
process.exit(pass ? 0 : 1);