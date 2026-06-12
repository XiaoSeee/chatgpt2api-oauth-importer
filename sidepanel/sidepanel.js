const elements = {
  runtimeText: document.getElementById('runtimeText'),
  refreshBtn: document.getElementById('refreshBtn'),
  saveState: document.getElementById('saveState'),
  hostInput: document.getElementById('hostInput'),
  keyInput: document.getElementById('keyInput'),
  tempApiInput: document.getElementById('tempApiInput'),
  tempAuthInput: document.getElementById('tempAuthInput'),
  tempCustomAuthInput: document.getElementById('tempCustomAuthInput'),
  passwordInput: document.getElementById('passwordInput'),
  emailsInput: document.getElementById('emailsInput'),
  saveBtn: document.getElementById('saveBtn'),
  testHostBtn: document.getElementById('testHostBtn'),
  testTempBtn: document.getElementById('testTempBtn'),
  summaryBar: document.getElementById('summaryBar'),
  currentEmail: document.getElementById('currentEmail'),
  startBtn: document.getElementById('startBtn'),
  stopBtn: document.getElementById('stopBtn'),
  retryBtn: document.getElementById('retryBtn'),
  resetBtn: document.getElementById('resetBtn'),
  steps: document.getElementById('steps'),
  logs: document.getElementById('logs'),
  clearLogsBtn: document.getElementById('clearLogsBtn'),
};

let hydrated = false;
let latestState = null;

/**
 * 向后台发送消息。
 *
 * @param {string} type 消息类型。
 * @param {object} payload 附加数据。
 * @returns {Promise<object>} 后台响应。
 */
function sendMessage(type, payload = {}) {
  return chrome.runtime.sendMessage({ type, ...payload });
}

/**
 * 转义 HTML，防止日志内容影响侧边栏结构。
 *
 * @param {string} value 原始文本。
 * @returns {string} 安全文本。
 */
function escapeHtml(value = '') {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * 采集当前表单配置。
 *
 * @returns {object} 配置对象。
 */
function collectSettings() {
  return {
    host: elements.hostInput.value,
    key: elements.keyInput.value,
    tempApi: elements.tempApiInput.value,
    tempAuth: elements.tempAuthInput.value,
    tempCustomAuth: elements.tempCustomAuthInput.value,
    password: elements.passwordInput.value,
    emails: elements.emailsInput.value,
  };
}

/**
 * 判断当前焦点是否在配置字段内。
 *
 * @returns {boolean} 正在编辑返回 true。
 */
function isEditingSettings() {
  return [
    elements.hostInput,
    elements.keyInput,
    elements.tempApiInput,
    elements.tempAuthInput,
    elements.tempCustomAuthInput,
    elements.passwordInput,
    elements.emailsInput,
  ].includes(document.activeElement);
}

/**
 * 将保存的配置同步到表单。
 *
 * @param {object} settings 保存的配置。
 */
function renderSettings(settings = {}) {
  if (hydrated && isEditingSettings()) return;
  elements.hostInput.value = settings.host || '';
  elements.keyInput.value = settings.key || '';
  elements.tempApiInput.value = settings.tempApi || '';
  elements.tempAuthInput.value = settings.tempAuth || '';
  elements.tempCustomAuthInput.value = settings.tempCustomAuth || '';
  elements.passwordInput.value = settings.password || '';
  elements.emailsInput.value = settings.emails || '';
  hydrated = true;
}

/**
 * 渲染邮箱池摘要。
 *
 * @param {object} summary 邮箱状态统计。
 */
function renderSummary(summary = {}) {
  const items = [
    ['total', '总数'],
    ['pending', '待跑'],
    ['running', '运行'],
    ['used', '成功'],
    ['failed', '失败'],
  ];
  elements.summaryBar.innerHTML = items.map(([key, label]) => `
    <div class="summary-item">
      <strong>${Number(summary[key] || 0)}</strong>
      <span>${label}</span>
    </div>
  `).join('');
}

/**
 * 将步骤状态转换成中文。
 *
 * @param {string} status 状态值。
 * @returns {string} 中文状态。
 */
function getStepStatusText(status) {
  if (status === 'active') return '进行中';
  if (status === 'success') return '完成';
  if (status === 'error') return '失败';
  if (status === 'skipped') return '跳过';
  return '等待';
}

/**
 * 渲染 8 步流程卡片。
 *
 * @param {Array<object>} steps 步骤列表。
 */
function renderSteps(steps = []) {
  elements.steps.innerHTML = steps.map((step, index) => `
    <div class="step ${escapeHtml(step.status || 'pending')}">
      <div class="step-index">${index + 1}</div>
      <div class="step-title">
        <strong>${escapeHtml(step.label || step.id)}</strong>
        <span title="${escapeHtml(step.message || '')}">${escapeHtml(step.message || '等待执行')}</span>
      </div>
      <span class="badge">${getStepStatusText(step.status)}</span>
    </div>
  `).join('');
}

/**
 * 将日志级别转换为中文。
 *
 * @param {string} level 日志级别。
 * @returns {string} 中文级别。
 */
function getLogLevelText(level) {
  if (level === 'success') return '成功';
  if (level === 'warn') return '警告';
  if (level === 'error') return '错误';
  return '信息';
}

/**
 * 渲染日志框。
 *
 * @param {Array<object>} logs 日志列表。
 */
function renderLogs(logs = []) {
  if (!logs.length) {
    elements.logs.innerHTML = '<div class="muted">暂无日志</div>';
    return;
  }
  elements.logs.innerHTML = logs.slice().reverse().map((log) => `
    <div class="log ${escapeHtml(log.level || 'info')}">
      <span class="log-level">${getLogLevelText(log.level)}</span>
      <span class="log-time">${escapeHtml(log.time || '')}</span>
      <div class="log-body">
        <div>${escapeHtml(log.message || '')}</div>
        <div class="log-meta">${escapeHtml(log.stepLabel || '')}${log.email ? ` · ${escapeHtml(log.email)}` : ''}</div>
      </div>
    </div>
  `).join('');
}

/**
 * 根据运行态启用或禁用按钮。
 *
 * @param {object} runtime 运行态。
 */
function renderRuntime(runtime = {}) {
  const running = Boolean(runtime.running);
  elements.runtimeText.textContent = running
    ? `运行中${runtime.stopRequested ? '，等待停止' : ''}`
    : '未运行';
  elements.currentEmail.textContent = `当前邮箱：${runtime.currentEmail || '-'}`;
  elements.startBtn.disabled = running;
  elements.stopBtn.disabled = !running;
  elements.retryBtn.disabled = running;
  elements.resetBtn.disabled = running;
}

/**
 * 渲染完整状态。
 *
 * @param {object} state 后台状态。
 */
function renderState(state) {
  latestState = state;
  renderSettings(state.settings || {});
  renderSummary(state.summary || {});
  renderSteps(state.steps || []);
  renderLogs(state.logs || []);
  renderRuntime(state.runtime || {});
}

/**
 * 从后台刷新状态。
 *
 * @returns {Promise<void>} 刷新完成。
 */
async function refreshState() {
  const response = await sendMessage('GET_STATE');
  if (response?.ok) renderState(response);
}

/**
 * 执行按钮操作并显示结果。
 *
 * @param {HTMLElement} button 触发按钮。
 * @param {Function} action 异步动作。
 * @param {string} successText 成功提示。
 * @returns {Promise<void>} 动作完成。
 */
async function runButtonAction(button, action, successText) {
  const previousText = button.textContent;
  button.disabled = true;
  button.textContent = '处理中';
  try {
    const response = await action();
    if (!response?.ok) throw new Error(response?.error || response?.errors?.join('；') || '操作失败');
    elements.saveState.textContent = successText;
    await refreshState();
  } catch (error) {
    elements.saveState.textContent = error?.message || String(error);
  } finally {
    button.disabled = false;
    button.textContent = previousText;
    renderRuntime(latestState?.runtime || {});
  }
}

elements.refreshBtn.addEventListener('click', () => refreshState());

elements.saveBtn.addEventListener('click', () => runButtonAction(
  elements.saveBtn,
  () => sendMessage('SAVE_SETTINGS', { settings: collectSettings() }),
  '配置已保存'
));

elements.testHostBtn.addEventListener('click', () => runButtonAction(
  elements.testHostBtn,
  async () => {
    await sendMessage('SAVE_SETTINGS', { settings: collectSettings() });
    return sendMessage('TEST_HOST');
  },
  'chatgpt2api 测试通过'
));

elements.testTempBtn.addEventListener('click', () => runButtonAction(
  elements.testTempBtn,
  async () => {
    await sendMessage('SAVE_SETTINGS', { settings: collectSettings() });
    return sendMessage('TEST_TEMP_EMAIL');
  },
  'Temp Email 测试通过'
));

elements.startBtn.addEventListener('click', () => runButtonAction(
  elements.startBtn,
  async () => {
    const saved = await sendMessage('SAVE_SETTINGS', { settings: collectSettings() });
    if (!saved?.ok) throw new Error(saved.errors?.join('；') || saved.error || '配置校验失败');
    return sendMessage('START_RUN');
  },
  '已开始运行'
));

elements.stopBtn.addEventListener('click', () => runButtonAction(
  elements.stopBtn,
  () => sendMessage('STOP_RUN'),
  '已请求停止'
));

elements.retryBtn.addEventListener('click', () => runButtonAction(
  elements.retryBtn,
  () => sendMessage('RETRY_FAILED'),
  '失败邮箱已重置'
));

elements.resetBtn.addEventListener('click', () => runButtonAction(
  elements.resetBtn,
  () => sendMessage('RESET_STATE'),
  '状态已重置'
));

elements.clearLogsBtn.addEventListener('click', () => runButtonAction(
  elements.clearLogsBtn,
  () => sendMessage('CLEAR_LOGS'),
  '日志已清空'
));

chrome.runtime.onMessage.addListener((message) => {
  if (message.type === 'STATE_CHANGED' || message.type === 'LOG_ENTRY') {
    refreshState().catch(() => {});
  }
});

refreshState().catch((error) => {
  elements.saveState.textContent = error?.message || String(error);
});
