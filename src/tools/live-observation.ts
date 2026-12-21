import { spawn } from 'node:child_process';

// Only reuse a visual poll as that same wait's final attachment, never as input geometry.
export function liveObservation<T>(cache: Map<string, unknown>, now = Date.now) {
  const key = 'computer.wait.frame';
  const owner = {};
  return {
    remember(value: T, at = now()) {
      cache.set(key, { owner, value, at });
    },
    take(): T | undefined {
      const entry = cache.get(key) as { owner: object; value: T; at: number } | undefined;
      if (entry?.owner !== owner) return;
      cache.delete(key);
      const age = now() - entry.at;
      return age >= 0 && age <= 200 ? entry.value : undefined;
    },
  };
}

// UIA notifications are hints only: waitUntil always checks the current tree again.
// The watcher emits no window titles, element names, screenshots or other user data.
const watcher = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes
Add-Type -ReferencedAssemblies UIAutomationClient,UIAutomationTypes,WindowsBase -TypeDefinition @'
using System;
using System.Windows.Automation;
using System.Threading;
public static class LiveWindowEvents {
  static AutoResetEvent changed = new AutoResetEvent(false);
  public static void Watch() {
    try {
      Automation.AddAutomationFocusChangedEventHandler((s,e) => changed.Set());
      Automation.AddAutomationEventHandler(WindowPattern.WindowOpenedEvent, AutomationElement.RootElement, TreeScope.Subtree, (s,e) => changed.Set());
      Automation.AddAutomationEventHandler(WindowPattern.WindowClosedEvent, AutomationElement.RootElement, TreeScope.Subtree, (s,e) => changed.Set());
      var deadline = DateTime.UtcNow.AddSeconds(30);
      while (DateTime.UtcNow < deadline) if (changed.WaitOne(500)) Console.WriteLine(1);
    } finally { Automation.RemoveAllEventHandlers(); }
  }
}
'@
[LiveWindowEvents]::Watch()`;

function watchWindows(wake: () => void): () => void {
  const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', watcher], {
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  child.on('error', () => {
    /* polling remains active when PowerShell is unavailable */
  });
  child.stdout.on('data', wake);
  return () => {
    child.stdout.off('data', wake);
    if (child.exitCode === null) child.kill();
  };
}

/** Lazily subscribe only when an element wait misses. Timer fallback covers ordinary control changes. */
export function liveElementWait(subscribe = watchWindows) {
  let stop: (() => void) | undefined;
  let wake: (() => void) | undefined;
  return {
    sleep(ms: number, signal?: AbortSignal): Promise<void> {
      if (signal?.aborted) return Promise.resolve();
      return new Promise((resolve) => {
        const finish = () => {
          clearTimeout(timer);
          signal?.removeEventListener('abort', finish);
          wake = undefined;
          resolve();
        };
        const timer = setTimeout(finish, ms);
        wake = finish;
        signal?.addEventListener('abort', finish, { once: true });
        stop ??= subscribe(() => wake?.());
      });
    },
    close() {
      wake?.();
      stop?.();
      stop = undefined;
    },
  };
}
