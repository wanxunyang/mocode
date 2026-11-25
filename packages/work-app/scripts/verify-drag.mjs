// 端到端验证：让真实打包产物进入 Windows 标题栏的系统模态移动循环，确认窗口退出拖动后仍响应。
//
// 普通 SetWindowPos 只会改变窗口位置，不会覆盖真人从标题栏拖动时的
// WM_SYSCOMMAND/SC_MOVE 模态循环；之前的验证因此漏掉了实际故障路径。
//
// 用法：node verify-drag.mjs <exe路径> [临时 userData 目录]
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const exe = process.argv[2];
if (!exe) throw new Error('请传入待验证的 exe 路径');
const suppliedUserData = process.argv[3];
const userData = suppliedUserData ?? mkdtempSync(path.join(os.tmpdir(), 'mocode-drag-'));
const log = (...parts) => console.log('[verify-drag]', ...parts);

const child = spawn(exe, [`--user-data-dir=${userData}`], {
  detached: false,
  stdio: 'ignore',
  windowsHide: false,
});
log(`启动 PID=${child.pid} userData=${userData}`);

/** 等主窗口出现（按进程 ID 找最大的可见顶层窗口，避开桌宠等小窗）。 */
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
          [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT rect);
          public delegate bool EnumProc(IntPtr h, IntPtr p);
          [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
        }
"@
      $found = [IntPtr]::Zero
      $largest = 0
      [W]::EnumWindows({ param($h,$p)
        $windowPid = 0
        [W]::GetWindowThreadProcessId($h, [ref]$windowPid) | Out-Null
        if ($windowPid -ne ${pid} -or -not [W]::IsWindowVisible($h)) { return $true }
        $rect = New-Object W+RECT
        if (-not [W]::GetWindowRect($h, [ref]$rect)) { return $true }
        $area = ($rect.Right - $rect.Left) * ($rect.Bottom - $rect.Top)
        if ($area -gt $largest) { $script:largest = $area; $script:found = $h }
        return $true
      }, [IntPtr]::Zero) | Out-Null
      Write-Output $found.ToInt64()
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
  process.exitCode = 1;
} else {
  log(`窗口句柄 ${hwnd}，进入标题栏拖动循环`);
}

let moveReport = '';
let driveFailed = false;
if (hwnd) {
  try {
    moveReport = execFileSync('powershell', ['-NoProfile', '-Command', `
      Add-Type @"
        using System;
        using System.Runtime.InteropServices;
        public class D {
          [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr h);
          [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT rect);
          [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
          [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
          [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr h, uint message, IntPtr wParam, IntPtr lParam);
          [DllImport("user32.dll", SetLastError=true)]
          public static extern IntPtr SendMessageTimeout(IntPtr h, uint message, IntPtr wParam, IntPtr lParam, uint flags, uint timeout, out UIntPtr result);
          [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
        }
"@
      $h = [IntPtr]${hwnd}
      $rect = New-Object D+RECT
      if (-not [D]::GetWindowRect($h, [ref]$rect)) { Write-Output 'WINDOW_GONE before drag'; exit 2 }
      $grabX = [int](($rect.Left + $rect.Right) / 2)
      $grabY = $rect.Top + 18
      [D]::SetForegroundWindow($h) | Out-Null
      [D]::SetCursorPos($grabX, $grabY) | Out-Null
      Start-Sleep -Milliseconds 150

      # WM_SYSCOMMAND + (SC_MOVE | HTCAPTION)：与从标题栏开始拖动走同一系统模态循环。
      if (-not [D]::PostMessage($h, 0x0112, [IntPtr]0xF012, [IntPtr]::Zero)) {
        Write-Output 'ENTER_MOVE_FAILED'; exit 2
      }
      Start-Sleep -Milliseconds 250
      for ($i = 0; $i -lt 180; $i++) {
        if (-not [D]::IsWindow($h)) { Write-Output "WINDOW_GONE at step $i"; exit 2 }
        $x = $grabX + [int]([Math]::Sin($i / 5.0) * 140)
        $y = $grabY + [int]([Math]::Cos($i / 7.0) * 70)
        [D]::SetCursorPos($x, $y) | Out-Null
        Start-Sleep -Milliseconds 12
      }

      # ESC 退出系统移动循环，再用带超时的同步消息区分“还活着”和“窗口线程仍响应”。
      [D]::PostMessage($h, 0x0100, [IntPtr]0x1B, [IntPtr]::Zero) | Out-Null
      [D]::PostMessage($h, 0x0101, [IntPtr]0x1B, [IntPtr]::Zero) | Out-Null
      Start-Sleep -Milliseconds 500
      if (-not [D]::IsWindow($h)) { Write-Output 'WINDOW_GONE after drag'; exit 2 }
      $result = [UIntPtr]::Zero
      $reply = [D]::SendMessageTimeout($h, 0, [IntPtr]::Zero, [IntPtr]::Zero, 3, 3000, [ref]$result)
      if ($reply -eq [IntPtr]::Zero) { Write-Output 'responsive=False'; exit 3 }
      Write-Output 'moved=180 responsive=True'
    `], { encoding: 'utf8', timeout: 120_000 }).trim();
  } catch (error) {
    driveFailed = true;
    moveReport = String(error.stdout || error.stderr || error.message).trim();
  }
  log(moveReport || '(拖动驱动无输出)');
}

// 给 Node 一次机会接收子进程退出事件；execFileSync 期间事件循环不会派发它。
await new Promise((resolve) => setTimeout(resolve, 800));
let processExists = false;
try {
  process.kill(child.pid, 0);
  processExists = true;
} catch { /* 进程已经退出 */ }
const alive = processExists && child.exitCode === null && child.signalCode === null;
const responsive = moveReport.includes('responsive=True');
log(`应用进程存活=${alive} 窗口响应=${responsive}`);

const crashLog = path.join(userData, 'crash.log');
const crashText = existsSync(crashLog) ? readFileSync(crashLog, 'utf8').trim() : '';
log(`crash.log: ${crashText || '(无)'}`);

try { if (processExists) child.kill(); } catch { /* 已退出 */ }
await new Promise((resolve) => setTimeout(resolve, 1200));
if (!suppliedUserData) {
  try { rmSync(userData, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }); } catch { /* 句柄稍后释放 */ }
}

const pass = Boolean(hwnd) && !driveFailed && alive && responsive && !crashText;
console.log(pass ? '[verify-drag] PASS' : '[verify-drag] FAIL');
process.exit(pass ? 0 : 1);
