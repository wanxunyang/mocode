import { app, BrowserWindow, ipcMain, screen, type IpcMainEvent, type IpcMainInvokeEvent } from 'electron';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CapsuleSpeech } from './voice/capsule-speech.js';
import { LiveTiming } from './voice/live-timing.js';

type Snapshot = { taskId: string; running: boolean; approval: boolean; status: string; summary?: string; history?: { role: string; text: string }[] };
type Entry = { projectId?: string; taskId?: string; clientId: string; preferences: { mode: string; autoApprove: boolean } };
type Task = { id: string; sessionId?: string; status: string };
const renderer = fileURLToPath(new URL('./renderer/', import.meta.url));
function owns(event: IpcMainEvent | IpcMainInvokeEvent, win?: BrowserWindow | null): boolean {
  return !!win && !win.isDestroyed() && event.sender === win.webContents && event.senderFrame === event.sender.mainFrame;
}

export function installCapsule(host: {
  main(): BrowserWindow | null | undefined;
  bind(projectId?: string, taskId?: string): Task | undefined;
  lookup(id: string): Task | undefined;
  question(id: string): { id: string; title: string; options: string[] } | undefined;
  send(value: Record<string, unknown>): void;
  hideActivity(): void;
  voice: import('./voice/remote.js').VoiceSelection;
  judge: import('./voice/judge.js').VoiceJudge;
}) {
  let active: ReturnType<typeof create> | undefined;
  function create(main: BrowserWindow, entry: Entry, initial: Task) {
    const { workArea } = screen.getDisplayMatching(main.getBounds());
    const width = Math.min(workArea.width, 440);
    const win = new BrowserWindow({
      width, height: 76, x: workArea.x + Math.floor((workArea.width - width) / 2), y: workArea.y + 12,
      frame: false, transparent: true, resizable: false, alwaysOnTop: true, skipTaskbar: true, show: false,
      webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, partition: 'capsule',
        preload: path.join(renderer, 'capsule-preload.cjs') },
    });
    const { webContents: contents } = win;
    contents.setWindowOpenHandler(() => ({ action: 'deny' }));
    contents.on('will-navigate', e => e.preventDefault());
    let id = initial.id;
    let ready = false, cancelled = false, closed = false;
    let snapshot: Snapshot = { taskId: id, approval: false, running: false, status: 'MoCode Live' };
    let mic = false, caption = '', error = '', showHistory = false;
    const current = () => !closed && host.lookup(id)?.id === id;
    const question = () => host.question(id);
    let lastQuestion = question(), boundary = Date.now();
    const waiting = () => !question() && host.lookup(id)?.status === 'waiting';
    const running = () => !!question() || snapshot.running || host.lookup(id)?.status === 'running' || waiting();
    let lastApproval = waiting();
    const paint = () => {
      if (!ready || closed || contents.isDestroyed()) return;
      const q = question();
      const approval = waiting();
      if (q !== lastQuestion || approval !== lastApproval) {
        lastApproval = approval;
        boundary = Date.now(); pending = ''; lastQuestion = q;
      }
      const history = showHistory && phase === 'ready' ? snapshot.history ?? [] : undefined;
      const height = (q && phase === 'ready' ? 212 : 76) + (history ? 284 : 0);
      if (win.getSize()[1] !== height) win.setSize(width, height);
      contents.send('capsule:state', { mic, error, phase, history, question: phase === 'ready' ? q : undefined, caption: caption || snapshot.summary || '',
        running: running(), approval: waiting(),
        status: cancelled ? '正在停止…' : snapshot.status });
    };
    contents.session.setPermissionCheckHandler((wc, permission, _origin, details) =>
      !closed && mic && wc === contents && permission === 'media' && details.mediaType === 'audio');
    contents.session.setPermissionRequestHandler((wc, permission, callback, details) => {
      callback(!closed && mic && wc === contents && permission === 'media' && 'mediaTypes' in details && details.mediaTypes?.length === 1 && details.mediaTypes[0] === 'audio');
    });
    let previous = '', goal = '', pending = '', pendingUntil = 0;
    let lastAt: number | undefined;
    let recent: string[] = [];
    let completedAt: number | undefined;
    function clearInteraction() {
      previous = goal = '';
      recent = [];
      lastAt = completedAt = undefined;
    }
    let phase: 'loading' | 'ready' | 'failed' = 'loading';
    const lifetime = new AbortController();
    function modelFailed() {
      if (closed) return;
      phase = 'failed';
      speech.mute();
      host.judge.release();
      paint();
    }
    async function prepare() {
      phase = 'loading'; paint();
      try {
        await host.judge.warmup(lifetime.signal, modelFailed);
        if (!closed && phase === 'loading') { phase = 'ready'; paint(); }
      } catch { modelFailed(); }
    }
    let gate = new AbortController();
    let queue = Promise.resolve();
    function resetJudge() {
      gate.abort();
      gate = new AbortController();
      pending = '';
    }
    function answer(q: NonNullable<ReturnType<typeof question>>, text: string) {
      if (q !== question() || cancelled || phase !== 'ready') return { ok: false };
      const ordinal = text.trim().match(/^第([一二三四1234])(?:个|项|种)?[。！!]?$/u);
      const index = ordinal ? Number(ordinal[1]) || '一二三四'.indexOf(ordinal[1]) + 1 : 0;
      const option = q.options[index - 1] ?? q.options.find(x => x === text);
      host.send({ type: 'approval', id, approvalId: q.id, action: option ? 'selected' : 'submitted', value: option ?? text });
      return { ok: true };
    }
    const timing = new LiveTiming();
    async function route(raw: string, signal: AbortSignal, startedAt: number, endedAt: number, asrMs: number) {
      const q = question();
      if (startedAt <= boundary || signal.aborted || !current() || cancelled || waiting()) return;
      if (/^[嗯啊呃哦噢唔诶\s\p{P}]+$/u.test(raw)) return;
      const text = pending && Date.now() < pendingUntil ? `${pending} ${raw}` : raw;
      pending = '';
      const wasRunning = running();
      const taskId = id;
      // 按开口时间判断续接，转写排队不消耗窗口。只继承正常完成的同一胶囊任务。
      const elapsed = completedAt === undefined ? Infinity : Math.max(0, startedAt - completedAt);
      const followUp = !wasRunning && elapsed <= 120_000 && host.lookup(id)?.status === 'completed';
      const judgeStart = Date.now();
      const decision = await host.judge.decide(text, wasRunning, previous, snapshot.status, lifetime.signal, {
        taskId, taskState: wasRunning ? 'running' : followUp ? 'completed' : 'idle',
        currentAction: followUp ? (elapsed <= 30_000 ? snapshot.summary ?? '' : '')
          : (snapshot.summary || snapshot.status).slice(0,160),
        pendingQuestion: q && [q.title, ...q.options].join(' · ').slice(0, 480),
        currentGoal: goal, lastAcceptedInstruction: previous.slice(-160),
        recentAcceptedMessages: recent.slice(), lastInteractionAt: lastAt,
      });
      const task = host.lookup(id);
      if (startedAt <= boundary || q !== question() || signal.aborted || closed || !task || task.id !== taskId || cancelled || waiting()) return;
      const activeNow = running();
      // 判断期间上一轮自然完成：只允许已放行的引导续接为新一轮，不重放停止指令。
      if (wasRunning !== activeNow && !(wasRunning && decision === '2' && task.status === 'completed' && completedAt !== undefined)) return;
      if (decision === '0') return;
      caption = '';
      if (q && (decision === '1' || decision === '2')) { answer(q, text); return; }
      switch (decision) {
        case '1':
          if (wasRunning || running()) { caption = '当前任务进行中，新任务未提交'; return paint(); }
          break;
        case '2': if (!wasRunning) return paint(); break;
        case '3': caption = snapshot.status || (running() ? '执行中' : '当前没有任务'); return paint();
        case '4': if (wasRunning && running()) action({ type: 'stop' }); return paint();
        case '5': caption = '在'; return paint();
        case '6': caption = '仅提问，未执行。请展开聊天提问'; return paint();
        case '7': pending = text.slice(-300); pendingUntil = Date.now() + 4000; caption = '请继续说…'; return paint();
        case '8': case '9': caption = '暂不支持语音暂停或恢复'; return paint();
        default: return paint();
      }
      try {
        timing.submission(endedAt, asrMs, Date.now() - judgeStart);
        host.send({ type: 'user_message', id });
        main.webContents.send('capsule:submitted', { taskId: id, text, running: activeNow });
        host.send({ type: 'run', capsuleVoice: true, id, sessionId: task.sessionId, prompt: text, attachments: [], clientId: entry.clientId,
          mode: entry.preferences.mode, autoApprove: entry.preferences.autoApprove });
        if (!wasRunning && !followUp) clearInteraction();
        completedAt = undefined;
        if (!activeNow) goal = text.slice(0, 240);
        recent = [...recent.slice(-2), text.slice(-160)];
        lastAt = Date.now();
        previous = text;
        caption = `已提交 · ${text}`;
      } catch { speech.mute(); error = '发送结果未知，请展开核对'; }
      paint();
    }
    const speech = new CapsuleSpeech((text, _generation, startedAt, endedAt, asrMs) => {
      const { signal } = gate;
      queue = queue.then(() => route(text, signal, startedAt, endedAt, asrMs)).catch(() => {
        if (!closed && phase === 'ready') modelFailed();
      });
    }, (label, message, listening) => {
      if (!listening && !message.startsWith('已暂停收音') && !message.startsWith('积压转写完成')) resetJudge();
      caption = label; error = message; mic = listening; paint();
    }, startedAt => {
      if (startedAt > boundary && current() && !cancelled && mic && phase === 'ready' && !question() && host.lookup(id)?.status === 'running') {
        host.send({ type: 'live_hold', id });
      }
    });
    const timeout = setTimeout(() => close(), 8000);
    function close(restore = true) {
      if (closed) return;
      closed = true;
      clearTimeout(timeout);
      active = undefined;
      resetJudge();
      lifetime.abort();
      host.judge.release();
      speech.dispose();
      // closed 回调中 BrowserWindow 已销毁，不能再访问 main.webContents。
      if (!main.isDestroyed()) {
        main.off('closed', destroyed);
        main.webContents.off('render-process-gone', failed);
        main.webContents.off('did-start-loading', failed);
      }
      if (!win.isDestroyed()) win.destroy();
      if (restore && !main.isDestroyed()) {
        main.show();
        if (!main.webContents.isDestroyed()) main.webContents.send('capsule:closed');
      }
    }
    const destroyed = () => close(false);
    const failed = () => close();
    main.once('closed', destroyed);
    main.webContents.once('render-process-gone', failed).once('did-start-loading', failed);
    win.once('closed', failed);
    contents.once('render-process-gone', failed);
    function update(next: Snapshot) {
      if (!current()) return close();
      if (next.taskId !== id) return;
      const completed = snapshot.running && !next.running;
      snapshot = next;
      if (completed && !cancelled && previous && host.lookup(id)?.status === 'completed') completedAt = Date.now();
      if (!running()) cancelled = false;
      if (completed && next.summary && caption.startsWith('已提交')) caption = '';
      paint();
    }
    function action(value: Record<string, unknown>) {
      if (!current()) { close(); return { ok: false }; }
      if (phase !== 'ready' && !['ready','retry','close','mute'].includes(String(value.type))) return { ok: false };
      switch (value.type) {
        case 'retry':
          if (phase === 'failed') void prepare();
          break;
        case 'ready':
          if (ready) break;
          clearTimeout(timeout);
          ready = true;
          host.hideActivity();
          win.showInactive();
          void prepare();
          break;
        case 'answer': {
          const q = question();
          if (!q || q.id !== value.id || typeof value.option !== 'string' || !q.options.includes(value.option)) return { ok: false };
          return answer(q, value.option);
        }
        case 'close': close(); break;
        case 'history': showHistory = !showHistory; paint(); break;
        case 'expand':
          if (!waiting()) return { ok: false };
          main.webContents.send('capsule:expand', { taskId: id });
          close(); break;
        case 'fresh':
          if (running() || cancelled) return { ok: false, error: '请先停止当前胶囊任务' };
          speech.mute();
          clearInteraction();
          const next = host.bind(entry.projectId);
          if (!next) return { ok: false, error: '工作空间已不可用' };
          id = next.id;
          snapshot = { taskId: id, running: false, approval: false, status: '新胶囊会话' };
          main.webContents.send('capsule:bound', { taskId: id });
          paint(); break;
        case 'mute': speech.mute(); break;
        case 'stop':
          speech.mute();
          if (!cancelled && running()) {
            cancelled = true;
            clearInteraction();
            host.send({ type: 'cancel', id });
            paint();
          }
          break;
        case 'openMic':
          if (!ready || cancelled || waiting()) return { ok: false, error: '请先处理当前任务' };
          host.judge.check();
          resetJudge();
          return { ok: true, generation: speech.open(host.voice.resolve()) };
        case 'prefix':
          if (!mic || cancelled || question() || host.lookup(id)?.status !== 'running') return { ok: true };
          return { ok: speech.accept(value, typeof value.startedAt !== 'number' || value.startedAt <= boundary) };
        case 'speech': case 'segment':
          return { ok: ready && mic && !cancelled && speech.accept(value, waiting() || (typeof value.startedAt === 'number' && value.startedAt <= boundary)) };
        default: return { ok: false };
      }
      return { ok: true };
    }
    return { win, close, update, action, timing, get taskId() { return id; }, refresh() {
      if (!current()) return close();
      paint();
    } };
  }
  ipcMain.handle('capsule:enter', async (event, entry: Entry) => {
    const main = host.main();
    if (!main || !owns(event, main) || active || !entry?.preferences) return { ok: false };
    const initial = host.bind(entry.projectId, entry.taskId);
    if (!initial) return { ok: false, error: '工作空间或会话已不可用' };
    const instance = create(main, entry, initial);
    active = instance;
    try {
      main.webContents.send('capsule:bound', { taskId: instance.taskId });
      await instance.win.loadFile(path.join(renderer, 'capsule.html'));
      return { ok: active === instance, taskId: instance.taskId };
    } catch { instance.close(); return { ok: false }; }
  });
  ipcMain.on('capsule:update', (event, value: Snapshot) => {
    if (owns(event, host.main())) active?.update(value);
  });
  ipcMain.handle('capsule:action', (event, value: Record<string, unknown>) => {
    if (!active || !owns(event, active.win)) return { ok: false };
    try { return active.action(value); }
    catch (cause) { return { ok: false, error: cause instanceof Error ? cause.message : '胶囊操作失败' }; }
  });
  app.on('will-quit', () => active?.close(false));
  return { observe(id: string, event: string) { if (active?.taskId === id) active.timing.observe(event); },
    bound: (id: string) => active?.taskId === id, mute: () => active?.action({ type: 'mute' }), visible: () => !!active, refresh: () => active?.refresh() };
}
