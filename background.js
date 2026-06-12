importScripts(
  'lib/config.js',
  'lib/cookies.js',
  'lib/oauth-api.js',
  'lib/callback.js',
  'lib/temp-email.js'
);

const STEP_DEFINITIONS = [
  { id: 'clear_cookies', label: '清 cookie' },
  { id: 'pick_email', label: '取邮箱' },
  { id: 'oauth_start', label: 'OAuth start' },
  { id: 'open_authorize', label: '打开授权页' },
  { id: 'fill_login', label: '填写登录' },
  { id: 'fetch_code', label: '获取验证码' },
  { id: 'capture_callback', label: '捕获 callback' },
  { id: 'oauth_finish', label: 'finish 导入' },
];

const DEFAULT_SETTINGS = {
  host: '',
  key: '',
  emails: '',
  tempApi: '',
  tempAuth: '',
  tempCustomAuth: '',
  password: '',
};

const DEFAULT_RUNTIME = {
  running: false,
  stopRequested: false,
  currentEmail: '',
  authTabId: null,
  startedAt: 0,
  finishedAt: 0,
};

const runner = {
  running: false,
  stopRequested: false,
  authTabId: null,
  callbackWaiter: null,
  callbackUrl: '',
  promise: null,
};

/**
 * 创建 8 步流程的默认状态。
 *
 * @returns {Array<{id:string,label:string,status:string,message:string,updatedAt:number}>} 步骤状态。
 */
function createDefaultSteps() {
  return STEP_DEFINITIONS.map((step) => ({
    ...step,
    status: 'pending',
    message: '',
    updatedAt: 0,
  }));
}

/**
 * 读取扩展本地状态，并补齐缺省字段。
 *
 * @returns {Promise<object>} 完整状态。
 */
async function getStoredState() {
  const data = await chrome.storage.local.get(['settings', 'emailPool', 'runtime', 'logs', 'steps']);
  return {
    settings: { ...DEFAULT_SETTINGS, ...(data.settings || {}) },
    emailPool: Array.isArray(data.emailPool) ? data.emailPool : [],
    runtime: { ...DEFAULT_RUNTIME, ...(data.runtime || {}) },
    logs: Array.isArray(data.logs) ? data.logs : [],
    steps: Array.isArray(data.steps) && data.steps.length ? data.steps : createDefaultSteps(),
  };
}

/**
 * 局部更新本地状态。
 *
 * @param {object} updates 待写入字段。
 * @returns {Promise<void>} 写入完成。
 */
async function setStoredState(updates) {
  await chrome.storage.local.set(updates);
  broadcastStateChanged();
}

/**
 * 通知侧边栏刷新状态。
 */
function broadcastStateChanged() {
  chrome.runtime.sendMessage({ type: 'STATE_CHANGED' }).catch(() => {});
}

/**
 * 通知侧边栏追加日志。
 *
 * @param {object} entry 日志条目。
 */
function broadcastLog(entry) {
  chrome.runtime.sendMessage({ type: 'LOG_ENTRY', entry }).catch(() => {});
}

/**
 * 添加一条日志，并把日志数量控制在 500 条以内。
 *
 * @param {string} level 日志级别。
 * @param {string} stepId 步骤 ID。
 * @param {string} email 当前邮箱。
 * @param {string} message 日志内容。
 * @returns {Promise<object>} 写入的日志条目。
 */
async function addLog(level, stepId, email, message) {
  const state = await getStoredState();
  const entry = {
    id: `${Date.now()}-${Math.random().toString(16).slice(2)}`,
    timestamp: Date.now(),
    time: new Date().toLocaleTimeString('zh-CN', { hour12: false }),
    level,
    stepId,
    stepLabel: STEP_DEFINITIONS.find((step) => step.id === stepId)?.label || stepId || '系统',
    email: email || '',
    message: String(message || ''),
  };
  const logs = [...state.logs, entry].slice(-500);
  await chrome.storage.local.set({ logs });
  broadcastLog(entry);
  return entry;
}

/**
 * 更新某一步的状态和说明。
 *
 * @param {string} stepId 步骤 ID。
 * @param {string} status pending、active、success、error 或 skipped。
 * @param {string} message 步骤说明。
 * @returns {Promise<void>} 更新完成。
 */
async function updateStep(stepId, status, message = '') {
  const state = await getStoredState();
  const steps = createDefaultSteps().map((step) => {
    const existing = state.steps.find((item) => item.id === step.id) || step;
    if (step.id !== stepId) return existing;
    return {
      ...existing,
      status,
      message,
      updatedAt: Date.now(),
    };
  });
  await chrome.storage.local.set({ steps });
  broadcastStateChanged();
}

/**
 * 重置单轮 8 步流程状态。
 *
 * @returns {Promise<void>} 重置完成。
 */
async function resetSteps() {
  await chrome.storage.local.set({ steps: createDefaultSteps() });
  broadcastStateChanged();
}

/**
 * 更新运行态。
 *
 * @param {object} updates 局部运行态。
 * @returns {Promise<void>} 更新完成。
 */
async function updateRuntime(updates) {
  const state = await getStoredState();
  const runtime = { ...state.runtime, ...updates };
  await chrome.storage.local.set({ runtime });
  broadcastStateChanged();
}

/**
 * 更新单个邮箱的状态。
 *
 * @param {string} email 邮箱地址。
 * @param {string} status pending、running、used 或 failed。
 * @param {string} reason 状态原因。
 * @returns {Promise<void>} 更新完成。
 */
async function updateEmailStatus(email, status, reason = '') {
  const state = await getStoredState();
  const emailPool = state.emailPool.map((item) => {
    if (item.email !== email) return item;
    return {
      ...item,
      status,
      reason,
      updatedAt: Date.now(),
    };
  });
  await chrome.storage.local.set({ emailPool });
  broadcastStateChanged();
}

/**
 * 判断是否已经收到停止请求。
 *
 * @returns {boolean} 需要停止返回 true。
 */
function shouldStop() {
  return runner.stopRequested;
}

/**
 * 等待指定时间，同时允许停止请求打断下一轮逻辑。
 *
 * @param {number} ms 等待毫秒数。
 * @returns {Promise<void>} 等待完成。
 */
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 保存配置并同步邮箱池状态。
 *
 * @param {object} rawSettings UI 传入的配置。
 * @returns {Promise<object>} 保存结果。
 */
async function saveSettings(rawSettings = {}) {
  const state = await getStoredState();
  const validation = ConfigUtils.validateConfig(rawSettings);
  const emailPool = ConfigUtils.mergeEmailPool(state.emailPool, validation.emails);
  await setStoredState({
    settings: validation.settings,
    emailPool,
  });
  await addLog(validation.ok ? 'success' : 'warn', 'settings', '', validation.ok
    ? '配置已保存'
    : `配置已保存，但仍需修正：${validation.errors.join('；')}`);
  return {
    ok: validation.ok,
    errors: validation.errors,
    settings: validation.settings,
    emailPool,
  };
}

/**
 * 重置邮箱池和运行状态。
 *
 * @returns {Promise<object>} 重置后的状态。
 */
async function resetState() {
  const state = await getStoredState();
  const validation = ConfigUtils.validateConfig(state.settings);
  const emailPool = ConfigUtils.mergeEmailPool([], validation.emails);
  runner.stopRequested = true;
  runner.callbackWaiter?.reject?.(new Error('运行状态已重置'));
  runner.callbackWaiter = null;
  await setStoredState({
    emailPool,
    runtime: { ...DEFAULT_RUNTIME },
    steps: createDefaultSteps(),
  });
  await addLog('info', 'system', '', '已重置邮箱池状态');
  return getStoredState();
}

/**
 * 将失败邮箱改回 pending，便于重新运行。
 *
 * @returns {Promise<object>} 更新结果。
 */
async function retryFailed() {
  const state = await getStoredState();
  const emailPool = state.emailPool.map((item) => {
    if (item.status !== 'failed') return item;
    return {
      ...item,
      status: 'pending',
      reason: '',
      updatedAt: Date.now(),
    };
  });
  await setStoredState({ emailPool });
  await addLog('info', 'system', '', '已将失败邮箱改回待运行');
  return { ok: true, emailPool };
}

/**
 * 清空日志框。
 *
 * @returns {Promise<object>} 清理结果。
 */
async function clearLogs() {
  await chrome.storage.local.set({ logs: [] });
  broadcastStateChanged();
  return { ok: true };
}

/**
 * 测试 chatgpt2api host 和管理员 Key。
 *
 * @returns {Promise<object>} 测试结果。
 */
async function testHost() {
  const state = await getStoredState();
  const host = ConfigUtils.normalizeHost(state.settings.host);
  if (!host || !state.settings.key) throw new Error('请先填写 chatgpt2api 地址和管理员 Key');
  const payload = await OAuthApi.getJson({
    host,
    key: state.settings.key,
    path: '/api/accounts',
  });
  await addLog('success', 'settings', '', 'chatgpt2api 连接测试通过');
  return { ok: true, payload };
}

/**
 * 测试 Temp Email API 和鉴权值。
 *
 * @returns {Promise<object>} 测试结果。
 */
async function testTempEmail() {
  const state = await getStoredState();
  const validation = ConfigUtils.validateConfig(state.settings);
  const email = validation.emails[0];
  if (!state.settings.tempApi || !state.settings.tempAuth) throw new Error('请先填写 Temp API 和 Temp Auth');
  const rows = await TempEmail.fetchMailList({
    tempApi: state.settings.tempApi,
    tempAuth: state.settings.tempAuth,
    tempCustomAuth: state.settings.tempCustomAuth,
  }, {
    email,
    limit: 5,
  });
  await addLog('success', 'settings', email || '', `Temp Email 连接测试通过，读取到 ${rows.length} 封邮件`);
  return { ok: true, count: rows.length };
}

/**
 * 创建或复用认证标签页打开授权 URL。
 *
 * @param {string} authorizeUrl OAuth 授权 URL。
 * @returns {Promise<chrome.tabs.Tab>} 认证标签页。
 */
async function openOrReuseAuthTab(authorizeUrl) {
  if (runner.authTabId) {
    try {
      const tab = await chrome.tabs.update(runner.authTabId, { url: authorizeUrl, active: true });
      return tab;
    } catch {
      runner.authTabId = null;
    }
  }
  const tab = await chrome.tabs.create({ url: authorizeUrl, active: true });
  runner.authTabId = tab.id;
  return tab;
}

/**
 * 尝试向标签页注入内容脚本。
 *
 * @param {number} tabId 标签页 ID。
 * @returns {Promise<void>} 注入完成或被安全忽略。
 */
async function injectContentScript(tabId) {
  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      files: ['content/openai-auth.js'],
    });
  } catch {
    // 页面尚未完成加载或当前 URL 不允许注入时，后续轮询会再次尝试。
  }
}

/**
 * 向认证页面发送消息，必要时先重新注入内容脚本。
 *
 * @param {number} tabId 标签页 ID。
 * @param {object} message 消息对象。
 * @returns {Promise<object>} 内容脚本响应。
 */
async function sendAuthMessage(tabId, message) {
  try {
    return await chrome.tabs.sendMessage(tabId, message);
  } catch {
    await injectContentScript(tabId);
    await sleep(300);
    return chrome.tabs.sendMessage(tabId, message);
  }
}

/**
 * 缩短 OAuth state 用于日志展示。
 *
 * state 可用于区分 OAuth 会话，但完整值较长。日志只显示头尾片段，
 * 既能定位是否新旧会话混用，又避免日志过度膨胀。
 *
 * @param {string} value OAuth state。
 * @returns {string} 适合日志输出的 state 摘要。
 */
function formatStateForLog(value = '') {
  const text = String(value || '').trim();
  if (!text) return '-';
  if (text.length <= 16) return text;
  return `${text.slice(0, 8)}...${text.slice(-6)}`;
}

/**
 * 查询标签页当前 URL 是否已经是 callback。
 *
 * @param {number} tabId 标签页 ID。
 * @param {string} expectedState 当前 OAuth 会话的 state。
 * @returns {Promise<{url:string,callback:string,isCallback:boolean,state:string}>} 当前 callback 检查结果。
 */
async function inspectCallbackFromTab(tabId, expectedState = '') {
  try {
    const tab = await chrome.tabs.get(tabId);
    const url = String(tab?.url || '');
    if (!CallbackUtils.isPlatformOAuthCallbackUrl(url)) {
      return { url, callback: '', isCallback: false, state: '' };
    }
    const state = CallbackUtils.getOAuthStateFromUrl(url);
    const callback = CallbackUtils.isExpectedOAuthCallbackUrl(url, expectedState) ? url : '';
    return { url, callback, isCallback: true, state };
  } catch {
    return { url: '', callback: '', isCallback: false, state: '' };
  }
}

/**
 * 读取标签页中属于当前 OAuth 会话的 callback URL。
 *
 * @param {number} tabId 标签页 ID。
 * @param {string} expectedState 当前 OAuth 会话的 state。
 * @returns {Promise<string>} state 匹配的 callback URL；没有命中时返回空字符串。
 */
async function getCallbackFromTab(tabId, expectedState = '') {
  const result = await inspectCallbackFromTab(tabId, expectedState);
  return result.callback;
}

/**
 * 创建当前认证标签页的 callback 等待器。
 *
 * @param {number} tabId 标签页 ID。
 * @param {number} timeoutMs 超时时间。
 * @param {object} options 等待选项。
 * @param {string} options.expectedState 当前 OAuth 会话的 state。
 * @param {string} options.email 当前邮箱，用于输出诊断日志。
 * @returns {Promise<string>} 捕获到的 callback URL。
 */
function waitForCallback(tabId, timeoutMs, options = {}) {
  runner.callbackWaiter?.reject?.(new Error('新的认证流程已开始'));
  runner.callbackUrl = '';
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      if (runner.callbackWaiter?.tabId === tabId) {
        runner.callbackWaiter = null;
      }
      reject(new Error('等待 callback 超时'));
    }, timeoutMs);
    runner.callbackWaiter = {
      tabId,
      email: options.email || '',
      expectedState: String(options.expectedState || '').trim(),
      ignoredStates: new Set(),
      resolve: (url) => {
        clearTimeout(timer);
        runner.callbackUrl = url;
        runner.callbackWaiter = null;
        resolve(url);
      },
      reject: (error) => {
        clearTimeout(timer);
        runner.callbackWaiter = null;
        reject(error);
      },
    };
  });
}

/**
 * 当导航事件或标签更新事件命中 callback 时，唤醒等待器。
 *
 * @param {number} tabId 标签页 ID。
 * @param {string} url 候选 URL。
 */
function resolveCallbackIfMatches(tabId, url) {
  if (!runner.callbackWaiter) return;
  if (runner.callbackWaiter.tabId !== tabId) return;
  if (!CallbackUtils.isPlatformOAuthCallbackUrl(url)) return;
  const expectedState = runner.callbackWaiter.expectedState || '';
  if (expectedState && !CallbackUtils.isExpectedOAuthCallbackUrl(url, expectedState)) {
    const actualState = CallbackUtils.getOAuthStateFromUrl(url);
    const ignoredKey = actualState || url;
    if (!runner.callbackWaiter.ignoredStates.has(ignoredKey)) {
      runner.callbackWaiter.ignoredStates.add(ignoredKey);
      addLog(
        'warn',
        'capture_callback',
        runner.callbackWaiter.email,
        `忽略旧 callback：state=${formatStateForLog(actualState)}，期望 state=${formatStateForLog(expectedState)}，继续等待当前账号跳转`
      ).catch(() => {});
    }
    return;
  }
  runner.callbackWaiter.resolve(url);
}

chrome.webNavigation.onBeforeNavigate.addListener((details) => {
  const url = CallbackUtils.getCallbackUrlFromNavigation(details, runner.callbackWaiter?.tabId);
  if (url) resolveCallbackIfMatches(details.tabId, url);
});

chrome.webNavigation.onCommitted.addListener((details) => {
  const url = CallbackUtils.getCallbackUrlFromNavigation(details, runner.callbackWaiter?.tabId);
  if (url) resolveCallbackIfMatches(details.tabId, url);
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  const url = CallbackUtils.getCallbackUrlFromTabUpdate(tabId, changeInfo, tab, runner.callbackWaiter?.tabId);
  if (url) resolveCallbackIfMatches(tabId, url);
});

/**
 * 驱动登录页面完成邮箱、密码、验证码和授权确认。
 *
 * @param {number} tabId 认证标签页 ID。
 * @param {object} settings 当前配置。
 * @param {string} email 当前邮箱。
 * @param {number} startedAt 本轮开始时间。
 * @param {Promise<string>} callbackPromise callback 等待器。
 * @param {string} expectedState 当前 OAuth 会话的 state。
 * @param {string} authorizeUrl 当前 OAuth 会话的授权 URL。
 * @returns {Promise<string>} 完整 callback URL。
 */
async function runAuthAutomation(tabId, settings, email, startedAt, callbackPromise, expectedState = '', authorizeUrl = '') {
  const callbackSignal = callbackPromise.then(
    (url) => ({ kind: 'callback', url }),
    (error) => ({ kind: 'callback_error', error })
  );
  let emailSubmitted = false;
  let passwordSubmitted = false;
  let codeSubmitted = false;
  let consentClicked = false;
  let ignoredTabCallbackState = '';
  let authRetryClickCount = 0;
  let authRetryReloadCount = 0;
  const maxAuthRetryClicks = 2;
  const maxAuthRetryReloads = 1;

  const resetLoginProgressAfterRecovery = () => {
    emailSubmitted = false;
    passwordSubmitted = false;
    codeSubmitted = false;
    consentClicked = false;
  };

  await updateStep('fill_login', 'active', '正在识别登录页面');
  await updateStep('capture_callback', 'active', '等待浏览器跳转到 callback');

  for (let attempt = 1; attempt <= 240; attempt += 1) {
    if (shouldStop()) throw new Error('用户已停止运行');

    const currentCallback = await inspectCallbackFromTab(tabId, expectedState);
    if (currentCallback.callback) return currentCallback.callback;
    if (currentCallback.isCallback
      && expectedState
      && currentCallback.state !== expectedState
      && ignoredTabCallbackState !== currentCallback.state) {
      ignoredTabCallbackState = currentCallback.state;
      await addLog(
        'warn',
        'capture_callback',
        email,
        `当前标签页仍停留在旧 callback：state=${formatStateForLog(currentCallback.state)}，期望 state=${formatStateForLog(expectedState)}，已忽略并等待新授权页加载`
      );
    }

    const signal = await Promise.race([
      callbackSignal,
      sleep(1200).then(() => ({ kind: 'tick' })),
    ]);
    if (signal.kind === 'callback') return signal.url;
    if (signal.kind === 'callback_error') throw signal.error;

    let stateResult;
    try {
      stateResult = await sendAuthMessage(tabId, { type: 'GET_AUTH_STATE' });
    } catch {
      await injectContentScript(tabId);
      continue;
    }
    if (!stateResult?.ok) {
      if (attempt % 10 === 0) await addLog('warn', 'fill_login', email, stateResult?.reason || '页面脚本暂不可用，继续等待');
      continue;
    }

    if (stateResult.state === 'retry_error_page') {
      if (stateResult.maxCheckAttemptsBlocked) {
        throw new Error('认证页触发 max_check_attempts 安全限制，继续重试可能加重风控，请稍后再运行');
      }
      if (stateResult.retryEnabled !== false && authRetryClickCount < maxAuthRetryClicks) {
        authRetryClickCount += 1;
        await addLog(
          'warn',
          'fill_login',
          email,
          `检测到认证错误页，正在点击“重试”恢复（${authRetryClickCount}/${maxAuthRetryClicks}）：${stateResult.reason || ''}`
        );
        const retryResult = await sendAuthMessage(tabId, { type: 'CLICK_AUTH_RETRY' });
        if (!retryResult?.ok) {
          await addLog('warn', 'fill_login', email, `点击认证错误页“重试”失败：${retryResult?.reason || '未知原因'}`);
        }
        resetLoginProgressAfterRecovery();
        await sleep(2500);
        continue;
      }
      if (authorizeUrl && authRetryReloadCount < maxAuthRetryReloads) {
        authRetryReloadCount += 1;
        authRetryClickCount = 0;
        resetLoginProgressAfterRecovery();
        await addLog(
          'warn',
          'open_authorize',
          email,
          `认证错误页点击重试后仍未恢复，正在重新打开本轮授权页（${authRetryReloadCount}/${maxAuthRetryReloads}）`
        );
        await chrome.tabs.update(tabId, { url: authorizeUrl, active: true });
        await sleep(3000);
        continue;
      }
      throw new Error(`认证错误页恢复失败：已点击重试 ${authRetryClickCount} 次、重开授权页 ${authRetryReloadCount} 次后仍未恢复`);
    } else if (stateResult.state === 'email_page' && !emailSubmitted) {
      await addLog('info', 'fill_login', email, '检测到邮箱页，正在填写邮箱');
      const result = await sendAuthMessage(tabId, { type: 'LOGIN_WITH_EMAIL', email });
      if (!result?.ok) throw new Error(result?.reason || '填写邮箱失败');
      emailSubmitted = true;
    } else if (stateResult.state === 'password_page' && !passwordSubmitted) {
      await addLog('info', 'fill_login', email, '检测到密码页，正在填写密码');
      const result = await sendAuthMessage(tabId, { type: 'LOGIN_WITH_PASSWORD', password: settings.password });
      if (!result?.ok) throw new Error(result?.reason || '填写密码失败');
      passwordSubmitted = true;
    } else if (stateResult.state === 'verification_page' && !codeSubmitted) {
      await updateStep('fill_login', 'success', '邮箱和密码已提交');
      await updateStep('fetch_code', 'active', '正在轮询邮箱验证码');
      await addLog('info', 'fetch_code', email, '检测到验证码页，开始查询 Temp Email');
      const codeResult = await TempEmail.pollTempEmailCode({
        tempApi: settings.tempApi,
        tempAuth: settings.tempAuth,
        tempCustomAuth: settings.tempCustomAuth,
      }, {
        email,
        afterTimestamp: startedAt,
        maxAttempts: 30,
        intervalMs: 3000,
        shouldStop,
        onAttempt: (attemptIndex, maxAttempts) => {
          addLog('info', 'fetch_code', email, `正在查询验证码（${attemptIndex}/${maxAttempts}）`).catch(() => {});
        },
        onMessages: ({ attempt, rows, sample, shape, diagnostics, source, timeFallbackEnabled, timeFallbackAfterAttempts, timeFallbackGraceMs, usedRelaxedFilters, usedTimeFallback }) => {
          const sourceLabel = source ? `（来源：${source}）` : '';
          addLog('info', 'fetch_code', email, `Temp Email 本次读取到 ${rows.length} 封邮件${sourceLabel}`).catch(() => {});
          if (timeFallbackEnabled === false) {
            addLog('info', 'fetch_code', email, `时间保护已启用：第 ${attempt}/${timeFallbackAfterAttempts} 轮暂不使用早于本轮或缺少时间的旧邮件`).catch(() => {});
          } else if (timeFallbackGraceMs) {
            addLog('info', 'fetch_code', email, `时间回退已启用：仅放宽最近 ${Math.round(timeFallbackGraceMs / 1000)} 秒内的邮件，明确更早的旧邮件仍会排除`).catch(() => {});
          }
          if (shape) {
            addLog('info', 'fetch_code', email, `邮件字段形态：${shape}`).catch(() => {});
          }
          if (diagnostics) {
            addLog('info', 'fetch_code', email, `邮件诊断：${diagnostics}`).catch(() => {});
          }
          if (sample) {
            addLog('info', 'fetch_code', email, `最近邮件样本：${sample}`).catch(() => {});
          }
          if (usedRelaxedFilters || usedTimeFallback) {
            const mode = usedTimeFallback ? '宽松匹配 + 时间回退' : '宽松匹配';
            addLog('warn', 'fetch_code', email, `严格规则未命中，已使用 ${mode} 命中验证码`).catch(() => {});
          }
        },
        onMiss: ({ attempt, sample, shape, userShape, diagnostics, userDiagnostics, userSource, userRows, userErrors, timeFallbackEnabled, timeFallbackAfterAttempts, timeFallbackGraceMs }) => {
          if (timeFallbackEnabled === false) {
            addLog('info', 'fetch_code', email, `时间保护已启用：第 ${attempt}/${timeFallbackAfterAttempts} 轮暂不使用早于本轮或缺少时间的旧邮件`).catch(() => {});
          } else if (timeFallbackGraceMs) {
            addLog('info', 'fetch_code', email, `时间回退已启用：仅放宽最近 ${Math.round(timeFallbackGraceMs / 1000)} 秒内的邮件，明确更早的旧邮件仍会排除`).catch(() => {});
          }
          if (shape) {
            addLog('info', 'fetch_code', email, `Admin 邮件字段形态：${shape}`).catch(() => {});
          }
          if (diagnostics) {
            addLog('info', 'fetch_code', email, `Admin 邮件诊断：${diagnostics}`).catch(() => {});
          }
          if (userSource) {
            addLog('info', 'fetch_code', email, `用户侧邮件接口 ${userSource} 返回 ${Array.isArray(userRows) ? userRows.length : 0} 封邮件`).catch(() => {});
          }
          if (userShape) {
            addLog('info', 'fetch_code', email, `用户侧邮件字段形态：${userShape}`).catch(() => {});
          }
          if (userDiagnostics) {
            addLog('info', 'fetch_code', email, `用户侧邮件诊断：${userDiagnostics}`).catch(() => {});
          }
          if (sample) {
            addLog('warn', 'fetch_code', email, `本轮仍未命中验证码，详情/列表样本：${sample}`).catch(() => {});
          }
          if (Array.isArray(userErrors) && userErrors.length) {
            addLog('warn', 'fetch_code', email, `用户侧邮件接口兜底未命中：${userErrors.slice(-3).join('；')}`).catch(() => {});
          }
        },
        onDetailError: ({ id, error }) => {
          addLog('warn', 'fetch_code', email, `Temp Email 详情接口不可用，已忽略：${id}，${error?.message || String(error)}`).catch(() => {});
        },
      });
      await addLog('success', 'fetch_code', email, `已获取验证码：${codeResult.code}`);
      const result = await sendAuthMessage(tabId, { type: 'SUBMIT_VERIFICATION_CODE', code: codeResult.code });
      if (!result?.ok) throw new Error(result?.reason || '填写验证码失败');
      codeSubmitted = true;
      await updateStep('fetch_code', 'success', '验证码已填写');
    } else if (stateResult.state === 'oauth_consent_page' && !consentClicked) {
      await addLog('info', 'fill_login', email, '检测到 OAuth 授权页，正在点击继续');
      const result = await sendAuthMessage(tabId, { type: 'CLICK_OAUTH_CONSENT' });
      if (!result?.ok) {
        await addLog('warn', 'fill_login', email, result?.reason || '没有找到授权按钮，继续等待');
      } else {
        consentClicked = true;
      }
    } else if (stateResult.state === 'callback_page') {
      const callback = await getCallbackFromTab(tabId, expectedState);
      if (callback) return callback;
    } else if (stateResult.state === 'captcha_page'
      || stateResult.state === 'add_phone_page'
      || stateResult.state === 'auth_error_page') {
      throw new Error(stateResult.reason || '登录页面要求人工处理');
    } else if (attempt % 12 === 0) {
      await addLog('info', 'fill_login', email, `等待页面进入下一步：${stateResult.reason || stateResult.state}`);
    }
  }

  throw new Error('自动登录等待超时');
}

/**
 * 执行单个邮箱的 OAuth 导入流程。
 *
 * @param {object} settings 当前配置。
 * @param {string} email 当前邮箱。
 * @returns {Promise<void>} 执行完成。
 */
async function runSingleEmail(settings, email) {
  const startedAt = Date.now();
  await resetSteps();
  await updateRuntime({ currentEmail: email });

  await updateStep('clear_cookies', 'active', '正在清理 OpenAI/ChatGPT cookies');
  await addLog('info', 'clear_cookies', email, '开始清理 OpenAI/ChatGPT cookies');
  const cookieResult = await CookieUtils.clearOpenAiCookies(chrome);
  await updateStep('clear_cookies', 'success', `已清理 ${cookieResult.removed}/${cookieResult.found} 个 cookie`);
  await addLog('success', 'clear_cookies', email, `已清理 ${cookieResult.removed}/${cookieResult.found} 个 cookie`);

  await updateStep('pick_email', 'active', '正在锁定邮箱');
  await updateEmailStatus(email, 'running', '正在运行');
  await updateStep('pick_email', 'success', `当前邮箱：${email}`);
  await addLog('info', 'pick_email', email, `开始处理邮箱：${email}`);

  await updateStep('oauth_start', 'active', '正在请求 OAuth start');
  const startResult = await OAuthApi.requestOAuthStart({
    host: settings.host,
    key: settings.key,
    email,
  });
  await updateStep('oauth_start', 'success', `session_id：${startResult.session_id}`);
  await addLog('success', 'oauth_start', email, `已创建 OAuth 会话：${startResult.session_id}`);
  const expectedState = CallbackUtils.getOAuthStateFromUrl(startResult.authorize_url);
  if (expectedState) {
    await addLog('info', 'oauth_start', email, `已绑定 OAuth state：${formatStateForLog(expectedState)}`);
  } else {
    await addLog('warn', 'oauth_start', email, 'authorize_url 未携带 state，callback 只能按标签页匹配');
  }

  await updateStep('open_authorize', 'active', '正在打开授权页');
  const tab = await openOrReuseAuthTab(startResult.authorize_url);
  runner.authTabId = tab.id;
  await updateRuntime({ authTabId: tab.id });
  await updateStep('open_authorize', 'success', `认证标签页：${tab.id}`);
  await addLog('info', 'open_authorize', email, `已打开授权页，标签页 ID：${tab.id}`);

  const callbackPromise = waitForCallback(tab.id, 10 * 60 * 1000, { expectedState, email });
  const callback = await runAuthAutomation(tab.id, settings, email, startedAt, callbackPromise, expectedState, startResult.authorize_url);
  await updateStep('capture_callback', 'success', '已捕获 callback URL');
  await addLog('success', 'capture_callback', email, '已捕获 OpenAI callback URL');

  await updateStep('oauth_finish', 'active', '正在调用 OAuth finish');
  const finishResult = await OAuthApi.requestOAuthFinish({
    host: settings.host,
    key: settings.key,
    sessionId: startResult.session_id,
    callback,
  });
  const imported = finishResult.added ?? finishResult.created ?? finishResult.refreshed ?? 0;
  await updateStep('oauth_finish', 'success', `导入完成，后端返回数量：${imported}`);
  await updateEmailStatus(email, 'used', '导入成功');
  await addLog('success', 'oauth_finish', email, 'OAuth 账号已成功导入；认证标签页保留以便排查，不会自动关闭其它标签页');
}

/**
 * 主队列循环，串行处理 pending 邮箱。
 *
 * @returns {Promise<void>} 队列完成。
 */
async function runQueue() {
  try {
    const initialState = await getStoredState();
    const validation = ConfigUtils.validateConfig(initialState.settings);
    if (!validation.ok) {
      throw new Error(validation.errors.join('；'));
    }
    const normalizedPool = ConfigUtils.mergeEmailPool(initialState.emailPool, validation.emails)
      .map((item) => item.status === 'running' ? { ...item, status: 'pending', reason: '' } : item);
    await chrome.storage.local.set({ emailPool: normalizedPool, settings: validation.settings });

    runner.running = true;
    runner.stopRequested = false;
    await updateRuntime({
      running: true,
      stopRequested: false,
      currentEmail: '',
      startedAt: Date.now(),
      finishedAt: 0,
      authTabId: runner.authTabId,
    });
    await addLog('info', 'system', '', '开始批量导入 OAuth 账号');

    while (!runner.stopRequested) {
      const state = await getStoredState();
      const next = state.emailPool.find((item) => item.status === 'pending');
      if (!next) break;
      try {
        await runSingleEmail(validation.settings, next.email);
      } catch (error) {
        const message = error?.message || String(error);
        await updateEmailStatus(next.email, 'failed', message);
        await updateStep('oauth_finish', 'error', message);
        await addLog('error', 'system', next.email, `当前邮箱失败：${message}`);
      }
    }

    if (runner.stopRequested) {
      await addLog('warn', 'system', '', '批量导入已停止');
    } else {
      await addLog('success', 'system', '', '批量导入队列已完成');
    }
  } catch (error) {
    await addLog('error', 'system', '', error?.message || String(error));
  } finally {
    runner.running = false;
    runner.stopRequested = false;
    runner.callbackWaiter?.reject?.(new Error('运行已结束'));
    runner.callbackWaiter = null;
    await updateRuntime({
      running: false,
      stopRequested: false,
      currentEmail: '',
      finishedAt: Date.now(),
      authTabId: runner.authTabId,
    });
  }
}

/**
 * 启动批量运行。
 *
 * @returns {Promise<object>} 启动结果。
 */
async function startRun() {
  if (runner.running) return { ok: true, message: '队列已经在运行' };
  runner.promise = runQueue();
  return { ok: true };
}

/**
 * 请求停止批量运行。
 *
 * @returns {Promise<object>} 停止结果。
 */
async function stopRun() {
  runner.stopRequested = true;
  await updateRuntime({ stopRequested: true });
  await addLog('warn', 'system', '', '已请求停止，当前步骤会尽快退出');
  return { ok: true };
}

/**
 * 处理侧边栏发来的消息。
 *
 * @param {object} message 消息对象。
 * @returns {Promise<object>} 响应对象。
 */
async function handleMessage(message = {}) {
  if (message.type === 'GET_STATE') {
    const state = await getStoredState();
    return {
      ok: true,
      ...state,
      summary: ConfigUtils.summarizeEmailPool(state.emailPool),
    };
  }
  if (message.type === 'SAVE_SETTINGS') return saveSettings(message.settings || {});
  if (message.type === 'START_RUN') return startRun();
  if (message.type === 'STOP_RUN') return stopRun();
  if (message.type === 'RESET_STATE') return resetState();
  if (message.type === 'RETRY_FAILED') return retryFailed();
  if (message.type === 'CLEAR_LOGS') return clearLogs();
  if (message.type === 'TEST_HOST') return testHost();
  if (message.type === 'TEST_TEMP_EMAIL') return testTempEmail();
  return { ok: false, error: `未知消息类型：${message.type || ''}` };
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  handleMessage(message)
    .then((result) => sendResponse(result))
    .catch((error) => sendResponse({ ok: false, error: error?.message || String(error) }));
  return true;
});

/**
 * 配置点击扩展图标时打开侧边栏。
 */
function configureSidePanelBehavior() {
  if (!chrome.sidePanel?.setPanelBehavior) return;
  chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
}

chrome.runtime.onInstalled.addListener(() => {
  configureSidePanelBehavior();
});

chrome.runtime.onStartup.addListener(() => {
  configureSidePanelBehavior();
});
