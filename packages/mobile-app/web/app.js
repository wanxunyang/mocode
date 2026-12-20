/* MoCode 手机端：与桌面共用同一事件流（work:agent-event / work:state 的服务端转发）。
 * 纯静态页，无打包器；token 在 URL hash（#t=…），存 localStorage 后清掉 hash。 */
(() => {
'use strict';

const $ = (id) => document.getElementById(id);
// 会话区渲染与桌面同一实现（esbuild 共享 bundle）：工具折叠/markdown/diff 不再自写。
// 干净会话口径：编辑也并进工具集合（standaloneEdits=false），小屏不铺散行；与桌面「干净会话」开关同档。
const conv = new MoCodeRender.Conversation($('messages'), { standaloneEdits: false });
const state = {
  token: '',
  // 本设备的发送端标识：user_prompt 回声按它跳过自己已画过的气泡（与桌面同一套去重）。
  clientId: (crypto.randomUUID ? crypto.randomUUID() : `m-${Date.now()}-${Math.random().toString(36).slice(2)}`),
  attachments: [],
  recording: false,
  voiceReady: false,
  ws: null,
  online: false,
  device: '',
  projects: [],
  workspaces: [],
  tasks: [],
  selectedProject: '',
  taskId: null,
  taskMeta: null,
  pendingApproval: null,
  running: false,
  newSpace: '',
  reconnectTimer: null,
};

/* ── 配对与连接 ── */
function initToken() {
  const hash = new URLSearchParams(location.hash.replace(/^#/, ''));
  const fromHash = hash.get('t');
  if (fromHash) {
    if (localStorage.getItem('mocode-mobile-token') !== fromHash) {
      localStorage.removeItem('mobile:list');
      localStorage.removeItem('mobile:turns');
      localStorage.setItem('mocode-mobile-token', fromHash);
    }
    history.replaceState(null, '', location.pathname);
  }
  state.token = fromHash || localStorage.getItem('mocode-mobile-token') || '';
}

// localStorage 已按来源隔离，同一地址换配对时也不能复用旧数据。
function cached(key) {
  try {
    if (state.token && localStorage.getItem('mocode-mobile-token') === state.token) {
      return JSON.parse(localStorage.getItem('mobile:' + key));
    }
  } catch { /* 存储不可用时只走网络 */ }
}
function remember(key, value) {
  try {
    if (state.token && localStorage.getItem('mocode-mobile-token') === state.token) {
      localStorage.setItem('mobile:' + key, JSON.stringify(value));
    }
  } catch { /* 配额不足不影响在线会话 */ }
}
function cacheTurn(taskId, data) {
  const items = data.recovery?.items?.length ? data.recovery.items : data.history || [];
  let start = items.length;
  let remaining = 5;
  let budget = 199900;
  for (let i = items.length - 1; i >= 0; i--) {
    budget -= JSON.stringify(items[i]).length + 1;
    if (budget < 0) break;
    if ((items[i].kind ?? items[i].role) === 'user') {
      start = i;
      if (--remaining === 0) break;
    }
  }
  const turns = (cached('turns') || []).filter(t => t.id !== taskId);
  const entry = { id: taskId, recovery: Boolean(data.recovery?.items?.length), items: items.slice(start) };
  if (items.length && JSON.stringify(entry).length < 200000) turns.unshift(entry);
  remember('turns', turns.slice(0, 5));
}
let saveListTimer;
let previewId = null;

async function api(path, options) {
  const sep = path.includes('?') ? '&' : '?';
  const res = await fetch(`/api/${path}${sep}token=${encodeURIComponent(state.token)}`, options);
  if (res.status === 401) { setOnline(false); throw new Error('配对已失效，请在电脑上重新扫码'); }
  if (!res.headers.get('content-type')?.includes('application/json')) throw new Error('无法连接电脑，请重连或重新扫码');
  return res.json();
}

function connect() {
  if (!state.token) { setOnline(false); return; }
  clearTimeout(state.reconnectTimer);
  if (state.ws) {
    state.ws.onclose = state.ws.onopen = state.ws.onmessage = null;
    state.ws.close();
  }
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  const ws = new WebSocket(`${proto}://${location.host}/ws?token=${encodeURIComponent(state.token)}`);
  state.ws = ws;
  ws.onopen = () => {
    setOnline(true);
    void refreshVoiceStatus();
    if (previewId) {
      opening?.controller.abort();
      opening = null;
      void openTask(previewId);
    }
  };
  ws.onclose = () => {
    setOnline(false);
    state.reconnectTimer = setTimeout(connect, 2500);
  };
  ws.onerror = () => ws.close();
  ws.onmessage = (event) => {
    let frame;
    try { frame = JSON.parse(event.data); } catch { return; }
    if (frame.t === 'hello' || frame.t === 'state') {
      applyBootstrap(frame.d);
      clearTimeout(saveListTimer);
      saveListTimer = setTimeout(() => remember('list', { device: state.device, projects: state.projects, tasks: state.tasks }), 100);
    }
    else if (frame.t === 'agent-event') applyAgentEvent(frame.d);
    else if (frame.t === 'error') toast(frame.d?.message || '出错了');
  };
}

function setOnline(online) {
  state.online = online;
  $('reconnect').classList.toggle('hidden', online);
  $('connection-note').textContent = state.tasks.length ? '连接中断 · 显示上次同步内容' : '正在连接电脑…';
  const pill = $('conn-pill');
  pill.textContent = online ? '在线' : '离线';
  pill.classList.toggle('offline', !online);
  $('device-dot').classList.toggle('online', online);
  $('device-name').textContent = online ? (state.device || '这台电脑') : '设备离线，保持桌面端在线后可继续发指令';
  $('hero-sub').textContent = online ? '任务与电脑实时同步 · 手机上发的指令电脑也会看到' : '连接断开，正在自动重连…';
}

function applyBootstrap(data) {
  if (!data) return;
  if (data.device) state.device = data.device;
  if (Array.isArray(data.projects)) state.projects = data.projects;
  if (Array.isArray(data.workspaces)) state.workspaces = data.workspaces;
  if (Array.isArray(data.tasks)) state.tasks = data.tasks;
  setOnline(state.online);
  renderSpaces();
  renderTasks();
  renderHome();
  if (state.taskId) {
    const task = state.tasks.find((t) => t.id === state.taskId);
    if (task) {
      state.taskMeta = task;
      renderChatHeader();
      syncRunBanner(task);
    }
  }
}

/* ── 侧栏 ── */
function renderSpaces() {
  const list = $('space-list');
  const spaces = [{ id: '', name: '全部任务' }, ...state.projects];
  list.innerHTML = spaces.map((p) => `
    <button class="space-item ${state.selectedProject === p.id ? 'active' : ''}" data-space="${esc(p.id)}">
      <span class="space-ico">${p.id ? '🗂' : '📋'}</span><span class="space-name">${esc(p.name)}</span>
    </button>`).join('');
  list.querySelectorAll('[data-space]').forEach((btn) => btn.addEventListener('click', () => {
    state.selectedProject = btn.dataset.space;
    renderSpaces(); renderTasks();
    closeDrawer();
    // 选空间 = 筛选会话列表，永远回列表页让用户挑会话；绝不直接跳进旧会话。
    showHome();
  }));
}

function taskSub(task) {
  const project = state.projects.find((p) => p.id === task.projectId);
  const name = project ? project.name : '独立任务';
  const time = formatTime(task.updatedAt);
  return `${name} · ${time}`;
}

function statusClass(task) {
  if (task.status === 'running') return 'running';
  if (task.status === 'waiting') return 'waiting';
  if (task.status === 'failed') return 'failed';
  if (task.status === 'completed') return 'completed';
  return '';
}

function visibleTasks() {
  const tasks = state.selectedProject
    ? state.tasks.filter((t) => t.projectId === state.selectedProject)
    : state.tasks;
  return [...tasks].sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
}

function renderTasks() {
  const list = $('task-list');
  const tasks = visibleTasks();
  list.innerHTML = tasks.length ? tasks.map((task) => `
    <button class="task-item ${state.taskId === task.id ? 'active' : ''}" data-task="${esc(task.id)}">
      <span class="task-row"><span class="status-dot ${statusClass(task)}"></span><span class="task-title">${esc(task.title)}</span></span>
      <span class="task-sub">${esc(taskSub(task))}${task.plan ? ` · 计划 ${task.plan.done}/${task.plan.total}` : ''}</span>
    </button>`).join('') : '<div class="home-empty">还没有会话</div>';
  list.querySelectorAll('[data-task]').forEach((btn) => btn.addEventListener('click', () => {
    closeDrawer();
    void openTask(btn.dataset.task);
  }));
}

function renderHome() {
  const list = $('home-list');
  const tasks = visibleTasks().slice(0, 50);
  list.innerHTML = tasks.length ? tasks.map((task) => `
    <button class="home-card" data-task="${esc(task.id)}">
      <span class="task-row"><span class="status-dot ${statusClass(task)}"></span><span class="task-title">${esc(task.title)}</span></span>
      <span class="task-sub">${esc(taskSub(task))}</span>
    </button>`).join('') : '<div class="home-empty">这里还没有任务。点右下角 ＋ 新建一个，任务会在这台电脑上执行。</div>';
  list.querySelectorAll('[data-task]').forEach((btn) => btn.addEventListener('click', () => void openTask(btn.dataset.task)));
}

/* ── 会话 ── */
let opening = null;
let historyController = null;

function scheduleOlder(taskId, before, signal) {
  if (!before || signal.aborted) return;
  const box = $('messages');
  setTimeout(async () => {
    if (signal.aborted) return;
    try {
      const data = await api(`task?id=${encodeURIComponent(taskId)}&page=older&before=${before}`, { signal });
      if (signal.aborted) return;
      if (!data.ok) throw new Error(data.message);
      // 每页保留自己的工具详情监听，不改当前轮的流式渲染状态。
      const group = el('div');
      group.style.display = 'contents';
      const older = new MoCodeRender.Conversation(group, { standaloneEdits: false });
      if (data.recovery?.items?.length) older.loadRecovery(data.recovery.items);
      else older.loadHistory(data.history || []);
      const anchor = box.querySelector('.message, .thread-notice');
      const top = anchor?.getBoundingClientRect().top;
      box.prepend(group);
      if (anchor) box.scrollTop += anchor.getBoundingClientRect().top - top;
      scheduleOlder(taskId, data.before, signal);
    } catch {
      if (signal.aborted) return;
      const retry = el('button', 'thread-notice');
      retry.textContent = '重新加载更早的消息';
      retry.onclick = () => { retry.remove(); scheduleOlder(taskId, before, signal); };
      box.prepend(retry);
    }
  }, 150);
}
async function openTask(taskId) {
  if (opening?.taskId === taskId) return;
  historyController?.abort();
  const controller = new AbortController();
  historyController = controller;
  opening = { taskId, controller };
  const timer = setTimeout(() => controller.abort(), 30000);
  // 加载完成前不绑定事件流，也不允许向上一个会话发送消息。
  state.taskId = null;
  state.taskMeta = state.tasks.find((task) => task.id === taskId);
  const composer = document.querySelector('#chat .composer');
  composer.classList.add('hidden');
  $('approval').classList.add('hidden');
  renderChatHeader();
  showChat();
  const status = el('div', 'thread-notice');
  status.textContent = '正在加载会话…';
  previewId = taskId;
  const preview = cached('turns')?.find(t => t.id === taskId);
  conv.clear();
  if (preview) {
    if (preview.recovery) conv.loadRecovery(preview.items);
    else conv.loadHistory(preview.items);
    status.textContent = '上次同步内容 · 正在刷新…';
  }
  $('messages').append(status);
  $('messages').scrollTop = $('messages').scrollHeight;
  try {
    const data = await api(`task?id=${encodeURIComponent(taskId)}&page=latest`, { signal: controller.signal });
    if (opening?.controller !== controller) return;
    if (!data.ok) throw new Error(data.message || '打不开这个会话');
    previewId = null;
    state.taskId = taskId;
    state.taskMeta = data.task;
    state.pendingApproval = null;
    conv.clear();
    const recovery = data.recovery;
    if (recovery && Array.isArray(recovery.items) && recovery.items.length) {
      // 恢复日志已含本应用内的完整轮次；磁盘历史与其重叠时以恢复日志为准。
      conv.loadRecovery(recovery.items);
      state.pendingApproval = recovery.pendingApproval || null;
    } else {
      conv.loadHistory(data.history || []);
    }
    state.running = Boolean(recovery?.running) || data.task.status === 'running' || data.task.status === 'waiting';
    composer.classList.remove('hidden');
    renderChatHeader();
    renderApproval();
    syncRunBanner(data.task);
    renderTasks();
    // 首屏画完再发下一页；后续不强制贴底，避免打断用户上滑。
    const box = $('messages');
    box.scrollTop = box.scrollHeight;
    requestAnimationFrame(() => scheduleOlder(taskId, data.before, controller.signal));
    setTimeout(() => cacheTurn(taskId, data), 0);
  } catch (error) {
    if (opening?.controller !== controller) return;
    state.taskId = null;
    composer.classList.add('hidden');
    status.textContent = controller.signal.aborted ? '会话加载超时 ' : '无法同步会话，请检查电脑连接 '; 
    const retry = el('button');
    retry.textContent = '重新加载';
    retry.onclick = () => void openTask(taskId);
    status.append(retry);
    if (!preview || !status.isConnected) $('messages').replaceChildren(status);
  } finally {
    clearTimeout(timer);
    if (opening?.controller === controller) opening = null;
  }
}

function renderChatHeader() {
  const task = state.taskMeta;
  $('chat-title').textContent = task ? task.title : '会话';
  const project = state.projects.find((p) => p.id === task?.projectId);
  $('chat-sub').textContent = `${state.device || '电脑'} · ${project ? project.name : '独立任务'}`;
}

function showChat() { $('home').classList.add('hidden'); $('chat').classList.remove('hidden'); }
function showHome() {
  previewId = null;
  historyController?.abort();
  opening = null;
  state.taskId = null; $('chat').classList.add('hidden'); $('home').classList.remove('hidden'); $('chat-title').textContent = state.selectedProject ? (state.projects.find((p) => p.id === state.selectedProject)?.name || '空间') : '全部任务'; $('chat-sub').textContent = state.device || ''; renderHome(); }

function syncRunBanner(task) {
  const running = task && (task.status === 'running' || task.status === 'waiting');
  state.running = Boolean(running);
  $('run-banner').classList.toggle('hidden', !running);
  $('run-text').textContent = task?.status === 'waiting' ? '等待你的审批…' : '正在执行…';
  $('send-btn').disabled = false;
}

/* ── 事件流：渲染全部交给共享 Conversation（与桌面同一实现） ── */
function applyAgentEvent(envelope) {
  if (!envelope || !state.taskId || envelope.requestId !== state.taskId) return;
  const payload = envelope.payload || {};
  // 跨端回声：自己发的那条已在提交时本地画过，只补其它端（电脑）发的。
  if (envelope.event === 'user_prompt' && String(payload.clientId ?? '') === state.clientId) return;
  const outcome = conv.applyEvent(envelope);
  switch (envelope.event) {
    case 'run_started':
      state.running = true;
      $('run-banner').classList.remove('hidden');
      $('run-text').textContent = '正在执行…';
      break;
    case 'approval_requested':
      state.pendingApproval = payload;
      $('run-text').textContent = '等待你的审批…';
      renderApproval();
      break;
    case 'run_completed':
      if (Array.isArray(payload.editedFiles) && payload.editedFiles.length) {
        conv.addNotice(`本轮改动 ${payload.editedFiles.length} 个文件`);
      }
      // fall through
    case 'run_aborted':
    case 'run_failed':
      state.running = false;
      state.pendingApproval = null;
      $('run-banner').classList.add('hidden');
      renderApproval();
      break;
    default:
      if (outcome === 'error') renderApproval();
      break;
  }
}

/* ── 审批 ── */
function renderApproval() {
  const box = $('approval');
  const approval = state.pendingApproval;
  if (!approval) { box.classList.add('hidden'); box.innerHTML = ''; return; }
  const options = Array.isArray(approval.options) ? approval.options.map(String) : [];
  const isInput = String(approval.type ?? (options.length ? 'choice' : 'input')) === 'input';
  const defaultIndex = Math.max(0, Math.min(Number(approval.defaultIndex) || 0, Math.max(0, options.length - 1)));
  box.classList.remove('hidden');
  box.innerHTML = `
    <div class="approval-title">需要你确认</div>
    <div class="approval-body">${esc(String(approval.title ?? 'MoCode 想继续一个操作'))}</div>
    ${approval.detail ? `<div class="approval-detail">${esc(String(approval.detail).slice(0, 2000))}</div>` : ''}
    ${isInput || approval.allowCustom !== false ? '<textarea rows="2" placeholder="输入你的回答…"></textarea>' : ''}
    <div class="approval-actions">
      ${options.map((opt, i) => `<button data-opt="${esc(opt)}" class="${i === defaultIndex ? 'primary' : ''}">${esc(opt)}</button>`).join('')}
      ${isInput ? '<button data-submit class="primary">提交</button>' : ''}
      <button data-cancel class="cancel">拒绝</button>
    </div>`;
  const answer = (value) => {
    send({ type: 'approval', id: state.taskId, approvalId: String(approval.approvalId ?? ''), ...value });
    state.pendingApproval = null;
    renderApproval();
  };
  box.querySelectorAll('[data-opt]').forEach((btn) => btn.addEventListener('click', () => answer({ action: 'selected', value: btn.dataset.opt })));
  box.querySelector('[data-submit]')?.addEventListener('click', () => {
    const text = box.querySelector('textarea')?.value.trim();
    answer(text ? { action: 'submitted', value: text } : { action: 'cancelled' });
  });
  box.querySelector('[data-cancel]')?.addEventListener('click', () => answer({ action: 'cancelled' }));
}

/* ── 发送 ── */
function send(value) {
  if (state.ws && state.ws.readyState === WebSocket.OPEN) {
    state.ws.send(JSON.stringify({ t: 'send', d: value }));
    return;
  }
  void api('send', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(value) }).catch((e) => toast(e.message));
}

async function submitInput() {
  const input = $('input');
  const text = input.value.trim();
  const batch = state.attachments.splice(0);
  renderAttachRow();
  if (!text && !batch.length) return;
  if (!state.online) { state.attachments.push(...batch); renderAttachRow(); toast('设备离线，保持桌面端在线后可继续发指令'); return; }
  if (!state.taskId) {
    // 首页直接发消息 = 新建会话（默认当前空间）。
    const title = text || batch[0]?.name || '新会话';
    const created = await api('task', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ title: title.slice(0, 40), projectId: state.selectedProject || undefined }) });
    if (!created.ok) { state.attachments.push(...batch); renderAttachRow(); toast(created.message || '创建失败'); return; }
    await openTask(created.task.id);
  }
  conv.addUser(text, batch);
  input.value = '';
  input.style.height = 'auto';
  send({ type: 'user_message', id: state.taskId });
  send({ type: 'run', id: state.taskId, prompt: text, sessionId: state.taskMeta?.sessionId, attachments: batch, clientId: state.clientId });
  state.running = true;
  $('run-banner').classList.remove('hidden');
  $('run-text').textContent = '正在执行…';
}

/* ── 附件：图片 dataUrl / 文本文件，上限与桌面 attachments.ts 同口径 ── */
const MAX_IMAGE = 4 * 1024 * 1024;
const MAX_DOC = 10 * 1024 * 1024;
const MAX_TEXT = 100000;
const MAX_ATTACH = 8;

function readAsDataURL(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(new Error('读取失败'));
    reader.readAsDataURL(file);
  });
}

async function addFiles(files) {
  for (const file of files) {
    if (state.attachments.length >= MAX_ATTACH) { toast(`最多 ${MAX_ATTACH} 个附件`); break; }
    try {
      if (file.type.startsWith('image/')) {
        if (file.size > MAX_IMAGE) { toast(`${file.name} 超过 4MB`); continue; }
        state.attachments.push({ name: file.name, dataUrl: await readAsDataURL(file) });
      } else {
        if (file.size > MAX_DOC) { toast(`${file.name} 超过 10MB`); continue; }
        const text = await file.text();
        if (text.includes('\u0000')) { toast(`${file.name} 不是文本文件，暂不支持`); continue; }
        const truncated = text.length > MAX_TEXT;
        state.attachments.push({ name: file.name, text: truncated ? text.slice(0, MAX_TEXT) : text, ...(truncated ? { truncated: true } : {}) });
      }
    } catch (error) { toast(error.message || '读取失败'); }
  }
  renderAttachRow();
}

function renderAttachRow() {
  const row = $('attach-row');
  row.classList.toggle('hidden', !state.attachments.length);
  row.innerHTML = state.attachments.map((item, i) => `
    <span class="attach-chip">
      ${item.dataUrl ? `<img src="${item.dataUrl}" alt="">` : '<span class="attach-doc">📄</span>'}
      <span class="attach-name">${esc(item.name)}</span>
      <button class="attach-remove" data-remove="${i}" aria-label="移除">✕</button>
    </span>`).join('');
  row.querySelectorAll('[data-remove]').forEach((btn) => btn.addEventListener('click', () => {
    state.attachments.splice(Number(btn.dataset.remove), 1);
    renderAttachRow();
  }));
}

/* ── 语音：录音在 APK 原生层（16kHz PCM），识别复用电脑本地 ASR ── */
function nativeBridge() { return window.MoCodeNative || null; }

function updateMicUI() {
  $('mic-btn').classList.toggle('recording', state.recording);
  $('rec-hint').classList.toggle('hidden', !state.recording);
  if (state.recording) $('rec-hint').textContent = '正在录音，点麦克风结束';
}

async function toggleMic() {
  const n = nativeBridge();
  if (!n || !n.startRecording) return;
  if (state.recording) {
    state.recording = false;
    $('rec-hint').textContent = '识别中…';
    $('rec-hint').classList.remove('hidden');
    $('mic-btn').classList.remove('recording');
    const pcm = n.stopRecording();
    try {
      const res = await api('transcribe', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ pcm, sampleRate: 16000 }) });
      if (res.ok && res.text) {
        const input = $('input');
        input.value += (input.value && !/\s$/.test(input.value) ? ' ' : '') + res.text;
        input.style.height = 'auto';
        input.style.height = `${Math.min(input.scrollHeight, 120)}px`;
        input.focus();
      } else toast(res.message || '识别失败');
    } catch (error) { toast(error.message || '识别失败'); }
    $('rec-hint').classList.add('hidden');
    updateMicUI();
    return;
  }
  if (!state.voiceReady) { toast('请先在电脑 MoCode 设置里开启语音输入并下载模型'); return; }
  if (n.micReady && !n.micReady()) { n.requestMic(); toast('请允许麦克风权限，然后再点一次'); return; }
  if (n.startRecording()) { state.recording = true; updateMicUI(); }
  else toast('无法开始录音');
}

async function refreshVoiceStatus() {
  if (!nativeBridge()) return;
  $('mic-btn').classList.remove('hidden');
  try { state.voiceReady = Boolean((await api('voice-status')).ready); } catch { state.voiceReady = false; }
}

/* ── 新建会话弹层 ── */
function openNewModal() {
  const spaces = state.workspaces.length ? state.workspaces : state.projects;
  state.newSpace = state.selectedProject || (spaces[0]?.id ?? '');
  const box = $('new-spaces');
  box.innerHTML = spaces.map((p) => `
    <button class="new-space ${state.newSpace === p.id ? 'selected' : ''}" data-space="${esc(p.id)}">
      <b>${esc(p.name)}</b><span>${esc(p.root || '')}</span>
    </button>`).join('') || '<div class="home-empty">电脑上还没有工作空间</div>';
  box.querySelectorAll('[data-space]').forEach((btn) => btn.addEventListener('click', () => {
    state.newSpace = btn.dataset.space;
    box.querySelectorAll('.new-space').forEach((n) => n.classList.toggle('selected', n.dataset.space === state.newSpace));
  }));
  $('new-title').value = '';
  $('new-modal').classList.remove('hidden');
}

async function createTask() {
  const title = $('new-title').value.trim() || '新会话';
  try {
    const created = await api('task', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ title, projectId: state.newSpace || undefined }) });
    if (!created.ok) { toast(created.message || '创建失败'); return; }
    $('new-modal').classList.add('hidden');
    await openTask(created.task.id);
    $('input').focus();
  } catch (error) { toast(error.message || '创建失败'); }
}

/* ── 工具 ── */
function el(tag, className) { const node = document.createElement(tag); if (className) node.className = className; return node; }
function esc(text) { return String(text ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
function formatTime(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const now = new Date();
  const sameDay = d.toDateString() === now.toDateString();
  const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  if (sameDay) return hm;
  return `${d.getMonth() + 1}/${d.getDate()} ${hm}`;
}
let toastTimer = null;
function toast(text) {
  const box = $('toast');
  box.textContent = text;
  box.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => box.classList.add('hidden'), 2600);
}

function openDrawer() { $('drawer').classList.add('open'); $('scrim').classList.remove('hidden'); }
function closeDrawer() { $('drawer').classList.remove('open'); $('scrim').classList.add('hidden'); }

/* ── 装配 ── */
function boot() {
  initToken();
  if (!state.token) {
    $('hero-sub').textContent = '请在电脑上打开「手机接入」，扫码配对这台设备';
    setOnline(false);
  }
  $('retry-link').onclick = connect;
  if (nativeBridge()?.rescan) {
    $('scan-link').classList.remove('hidden');
    $('scan-link').onclick = () => nativeBridge().rescan();
  }
  $('menu-btn').addEventListener('click', openDrawer);
  $('drawer-close').addEventListener('click', closeDrawer);
  $('scrim').addEventListener('click', closeDrawer);
  $('new-task').addEventListener('click', () => { closeDrawer(); openNewModal(); });
  $('fab').addEventListener('click', openNewModal);
  $('new-cancel').addEventListener('click', () => $('new-modal').classList.add('hidden'));
  $('new-create').addEventListener('click', () => void createTask());
  $('send-btn').addEventListener('click', () => void submitInput());
  $('stop-btn').addEventListener('click', () => { if (state.taskId) send({ type: 'cancel', id: state.taskId }); });
  $('attach-btn').addEventListener('click', () => $('file-input').click());
  $('file-input').addEventListener('change', (event) => {
    void addFiles([...event.target.files]);
    event.target.value = '';
  });
  $('mic-btn').addEventListener('click', () => void toggleMic());
  const input = $('input');
  input.addEventListener('input', () => { input.style.height = 'auto'; input.style.height = `${Math.min(input.scrollHeight, 120)}px`; });
  input.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) { event.preventDefault(); void submitInput(); }
  });
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && (!state.ws || state.ws.readyState !== WebSocket.OPEN)) connect();
  });
  applyBootstrap(cached('list') || {});
  connect();
}

boot();
})();