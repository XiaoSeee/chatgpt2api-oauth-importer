(function openAiAuthContentScript() {
  if (globalThis.__CHATGPT2API_OAUTH_IMPORTER_CONTENT_LOADED__) return;
  globalThis.__CHATGPT2API_OAUTH_IMPORTER_CONTENT_LOADED__ = true;

  const STATE = {
    EMAIL_PAGE: 'email_page',
    PASSWORD_PAGE: 'password_page',
    VERIFICATION_PAGE: 'verification_page',
    OAUTH_CONSENT_PAGE: 'oauth_consent_page',
    ADD_PHONE_PAGE: 'add_phone_page',
    CAPTCHA_PAGE: 'captcha_page',
    AUTH_ERROR_PAGE: 'auth_error_page',
    RETRY_ERROR_PAGE: 'retry_error_page',
    CALLBACK_PAGE: 'callback_page',
    UNKNOWN: 'unknown',
  };

  const AUTH_RETRY_TITLE_PATTERN = /something\s+went\s+wrong|oops[,，]?\s*(?:an\s+)?error\s+occurred|糟糕.*出错|出错了|发生错误|出了问题/i;
  const AUTH_ROUTE_ERROR_PATTERN = /route\s+error|invalid\s+content\s+type|405\s+method\s+not\s+allowed|did\s+not\s+provide\s+an?\s+[`'"]?action|post\s+request\s+to\s+["']?\/(?:email-verification|log-in|phone-verification)/i;
  const AUTH_RETRY_DETAIL_PATTERN = /timed?\s*out|timeout|failed\s+to\s+fetch|network\s+error|fetch\s+failed|invalid\s+content\s+type/i;

  /**
   * 等待页面 UI 进入可操作状态。
   *
   * @param {number} ms 等待毫秒数。
   * @returns {Promise<void>} 等待完成。
   */
  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  /**
   * 判断元素是否可见且可交互。
   *
   * @param {Element|null} element DOM 元素。
   * @returns {boolean} 可见返回 true。
   */
  function isVisible(element) {
    if (!element) return false;
    const style = globalThis.getComputedStyle(element);
    const rect = element.getBoundingClientRect();
    return style.visibility !== 'hidden'
      && style.display !== 'none'
      && rect.width > 0
      && rect.height > 0;
  }

  /**
   * 查询第一个可见元素。
   *
   * @param {string[]} selectors CSS 选择器列表。
   * @returns {Element|null} 第一个可见元素。
   */
  function findVisible(selectors) {
    for (const selector of selectors) {
      for (const element of document.querySelectorAll(selector)) {
        if (isVisible(element)) return element;
      }
    }
    return null;
  }

  /**
   * 触发原生输入事件，确保 React/Vue 等框架能收到变更。
   *
   * @param {HTMLInputElement|HTMLTextAreaElement} input 输入框。
   * @param {string} value 输入值。
   */
  function setInputValue(input, value) {
    const prototype = input instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : HTMLInputElement.prototype;
    const descriptor = Object.getOwnPropertyDescriptor(prototype, 'value');
    if (descriptor?.set) descriptor.set.call(input, value);
    else input.value = value;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
  }

  /**
   * 模拟点击元素。
   *
   * @param {Element|null} element 待点击元素。
   * @returns {boolean} 成功点击返回 true。
   */
  function clickElement(element) {
    if (!element || !isVisible(element)) return false;
    element.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, view: window }));
    element.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, view: window }));
    element.click();
    return true;
  }

  /**
   * 判断按钮文本是否匹配任意关键词。
   *
   * @param {Element} element 按钮元素。
   * @param {RegExp} pattern 文案匹配规则。
   * @returns {boolean} 匹配返回 true。
   */
  function buttonTextMatches(element, pattern) {
    const text = [
      element.textContent,
      element.getAttribute('aria-label'),
      element.getAttribute('value'),
      element.getAttribute('title'),
    ].filter(Boolean).join(' ').trim();
    return pattern.test(text);
  }

  /**
   * 查找可点击的主要按钮。
   *
   * @param {RegExp} pattern 按钮文案规则。
   * @returns {Element|null} 按钮元素。
   */
  function findButtonByText(pattern) {
    const candidates = Array.from(document.querySelectorAll('button, input[type="submit"], a[role="button"], [role="button"]'));
    return candidates.find((element) => isVisible(element) && !element.disabled && buttonTextMatches(element, pattern)) || null;
  }

  /**
   * 读取页面文本快照，用于判断 OpenAI 认证页是否进入可恢复错误页。
   *
   * @returns {string} 页面正文与标题的短文本。
   */
  function getPageTextSnapshot() {
    return [
      document.title,
      document.body?.innerText,
    ].filter(Boolean).join(' ').replace(/\s+/g, ' ').trim();
  }

  /**
   * 查找 OpenAI 认证错误页上的“重试”按钮。
   *
   * @param {object} options 查询选项。
   * @param {boolean} options.allowDisabled 是否允许返回不可点击按钮。
   * @returns {Element|null} 重试按钮。
   */
  function getAuthRetryButton(options = {}) {
    const { allowDisabled = false } = options;
    const direct = document.querySelector('button[data-dd-action-name="Try again"]');
    if (direct && isVisible(direct) && (allowDisabled || !direct.disabled)) {
      return direct;
    }
    const candidates = Array.from(document.querySelectorAll('button, [role="button"], input[type="button"], input[type="submit"]'));
    return candidates.find((element) => {
      if (!isVisible(element) || (!allowDisabled && element.disabled)) return false;
      return buttonTextMatches(element, /重试|try\s+again|retry/i);
    }) || null;
  }

  /**
   * 判断当前页是否是 OpenAI 认证流程中的可恢复错误页。
   *
   * @returns {object|null} 错误页状态；不是错误页时返回 null。
   */
  function getAuthRetryErrorPageState() {
    const retryButton = getAuthRetryButton({ allowDisabled: true });
    if (!retryButton) return null;
    const text = getPageTextSnapshot();
    const titleMatched = AUTH_RETRY_TITLE_PATTERN.test(text);
    const routeErrorMatched = AUTH_ROUTE_ERROR_PATTERN.test(text);
    const detailMatched = AUTH_RETRY_DETAIL_PATTERN.test(text);
    const maxCheckAttemptsBlocked = /max_check_attempts/i.test(text);
    if (!titleMatched && !routeErrorMatched && !detailMatched && !maxCheckAttemptsBlocked) return null;
    return {
      url: window.location.href,
      retryEnabled: !retryButton.disabled,
      titleMatched,
      routeErrorMatched,
      detailMatched,
      maxCheckAttemptsBlocked,
      textPreview: text.slice(0, 180),
      retryButton,
    };
  }

  /**
   * 查找邮箱输入框。
   *
   * @returns {HTMLInputElement|null} 邮箱输入框。
   */
  function findEmailInput() {
    return findVisible([
      'input[type="email"]',
      'input[name*="email" i]',
      'input[id*="email" i]',
      'input[autocomplete="email"]',
      'input[inputmode="email"]',
    ]);
  }

  /**
   * 查找密码输入框。
   *
   * @returns {HTMLInputElement|null} 密码输入框。
   */
  function findPasswordInput() {
    return findVisible([
      'input[type="password"]',
      'input[name*="password" i]',
      'input[id*="password" i]',
      'input[autocomplete="current-password"]',
    ]);
  }

  /**
   * 查找单框验证码输入框。
   *
   * @returns {HTMLInputElement|null} 验证码输入框。
   */
  function findSingleCodeInput() {
    return findVisible([
      'input[name="code"]',
      'input[name*="code" i]',
      'input[id*="code" i]',
      'input[autocomplete="one-time-code"]',
      'input[inputmode="numeric"]',
    ]);
  }

  /**
   * 查找六格验证码输入框。
   *
   * @returns {HTMLInputElement[]} 验证码分格输入框。
   */
  function findSplitCodeInputs() {
    const candidates = Array.from(document.querySelectorAll([
      'input[autocomplete="one-time-code"]',
      'input[inputmode="numeric"]',
      'input[type="tel"]',
      'input[maxlength="1"]',
      'input[aria-label*="code" i]',
      'input[aria-label*="digit" i]',
    ].join(','))).filter((element) => isVisible(element) && !element.disabled);
    const unique = Array.from(new Set(candidates));
    return unique.length >= 6 ? unique.slice(0, 6) : [];
  }

  /**
   * 根据 URL、文本和输入框识别当前登录状态。
   *
   * @returns {{state:string,reason:string,url:string}} 页面状态。
   */
  function inspectLoginAuthState() {
    const url = window.location.href;
    const bodyText = String(document.body?.innerText || '').replace(/\s+/g, ' ').trim();
    const lowerText = bodyText.toLowerCase();

    if (/^https:\/\/platform\.openai\.com\/auth\/callback\b/i.test(url)) {
      return { state: STATE.CALLBACK_PAGE, reason: '已进入 OpenAI callback 页面', url };
    }
    if (/captcha|cf-challenge|verify you are human|human verification|安全验证|人机验证/i.test(lowerText)) {
      return { state: STATE.CAPTCHA_PAGE, reason: '页面要求人机验证，自动流程无法继续', url };
    }
    if (/phone number|add phone|verify phone|手机|电话号码/i.test(lowerText)) {
      return { state: STATE.ADD_PHONE_PAGE, reason: '页面要求手机号验证，自动流程无法继续', url };
    }
    const retryPageState = getAuthRetryErrorPageState();
    if (retryPageState) {
      const reasonParts = [];
      if (retryPageState.routeErrorMatched) reasonParts.push('Route Error');
      if (retryPageState.detailMatched) reasonParts.push('网络/内容类型错误');
      if (retryPageState.titleMatched) reasonParts.push('错误页标题');
      if (retryPageState.maxCheckAttemptsBlocked) reasonParts.push('max_check_attempts');
      return {
        state: STATE.RETRY_ERROR_PAGE,
        reason: `认证页出现可重试错误：${reasonParts.join('、') || '未知错误'}；retryEnabled=${retryPageState.retryEnabled}`,
        url,
        retryEnabled: retryPageState.retryEnabled,
        maxCheckAttemptsBlocked: retryPageState.maxCheckAttemptsBlocked,
        textPreview: retryPageState.textPreview,
      };
    }
    if (/wrong password|incorrect password|invalid email or password|密码错误|账号或密码/i.test(lowerText)) {
      return { state: STATE.AUTH_ERROR_PAGE, reason: '页面提示账号或密码错误', url };
    }
    if (findPasswordInput()) {
      return { state: STATE.PASSWORD_PAGE, reason: '等待填写密码', url };
    }
    if (findSplitCodeInputs().length >= 6 || findSingleCodeInput() || /verification code|enter code|check your email|验证码|输入代码/i.test(bodyText)) {
      return { state: STATE.VERIFICATION_PAGE, reason: '等待填写邮箱验证码', url };
    }
    if (document.querySelector('form[action*="/sign-in-with-chatgpt/" i][action*="/consent" i]')
      || /authorize|authorization|consent|continue to|允许|授权|继续/i.test(bodyText) && /platform\.openai\.com|openai\.com/.test(window.location.hostname)) {
      return { state: STATE.OAUTH_CONSENT_PAGE, reason: '等待确认 OAuth 授权', url };
    }
    if (findEmailInput()) {
      return { state: STATE.EMAIL_PAGE, reason: '等待填写邮箱', url };
    }
    return { state: STATE.UNKNOWN, reason: '暂未识别页面状态', url };
  }

  /**
   * 填写邮箱并点击继续。
   *
   * @param {string} email 当前邮箱。
   * @returns {Promise<object>} 执行结果。
   */
  async function loginWithEmail(email) {
    const input = findEmailInput();
    if (!input) return { ok: false, reason: '没有找到邮箱输入框' };
    input.focus();
    setInputValue(input, email);
    await sleep(150);
    const button = findButtonByText(/continue|next|sign in|log in|继续|下一步|登录/i)
      || input.closest('form')?.querySelector('button, input[type="submit"]');
    if (!clickElement(button)) {
      input.closest('form')?.requestSubmit?.();
    }
    return { ok: true, reason: '已填写邮箱并提交' };
  }

  /**
   * 填写密码并点击登录。
   *
   * @param {string} password 登录密码。
   * @returns {Promise<object>} 执行结果。
   */
  async function loginWithPassword(password) {
    const input = findPasswordInput();
    if (!input) return { ok: false, reason: '没有找到密码输入框' };
    input.focus();
    setInputValue(input, password);
    await sleep(150);
    const button = findButtonByText(/continue|next|sign in|log in|submit|继续|下一步|登录/i)
      || input.closest('form')?.querySelector('button, input[type="submit"]');
    if (!clickElement(button)) {
      input.closest('form')?.requestSubmit?.();
    }
    return { ok: true, reason: '已填写密码并提交' };
  }

  /**
   * 填写 6 位邮箱验证码并提交。
   *
   * @param {string} code 验证码。
   * @returns {Promise<object>} 执行结果。
   */
  async function submitVerificationCode(code) {
    const normalizedCode = String(code || '').replace(/\D/g, '').slice(0, 6);
    if (normalizedCode.length !== 6) return { ok: false, reason: '验证码不是 6 位数字' };

    const splitInputs = findSplitCodeInputs();
    if (splitInputs.length >= 6) {
      for (let index = 0; index < 6; index += 1) {
        splitInputs[index].focus();
        setInputValue(splitInputs[index], normalizedCode[index]);
        splitInputs[index].dispatchEvent(new KeyboardEvent('keyup', { bubbles: true, key: normalizedCode[index] }));
        await sleep(60);
      }
    } else {
      const input = findSingleCodeInput();
      if (!input) return { ok: false, reason: '没有找到验证码输入框' };
      input.focus();
      setInputValue(input, normalizedCode);
    }

    await sleep(200);
    const button = findButtonByText(/continue|verify|submit|next|继续|验证|确认|下一步/i)
      || document.querySelector('form button, form input[type="submit"]');
    if (button) clickElement(button);
    return { ok: true, reason: '已填写验证码' };
  }

  /**
   * 在 OAuth consent 页面点击继续或授权按钮。
   *
   * @returns {Promise<object>} 执行结果。
   */
  async function clickOAuthConsent() {
    const form = document.querySelector('form[action*="/sign-in-with-chatgpt/" i][action*="/consent" i]');
    const button = findButtonByText(/continue|authorize|allow|approve|confirm|继续|授权|允许|确认/i)
      || form?.querySelector('button, input[type="submit"]');
    if (!button) return { ok: false, reason: '没有找到 OAuth 授权按钮' };
    clickElement(button);
    return { ok: true, reason: '已点击 OAuth 授权继续按钮' };
  }

  /**
   * 点击 OpenAI 认证错误页上的“重试”按钮。
   *
   * @returns {Promise<object>} 点击结果。
   */
  async function clickAuthRetry() {
    const retryPageState = getAuthRetryErrorPageState();
    if (!retryPageState) return { ok: false, reason: '当前页面不是可恢复的认证错误页' };
    if (!retryPageState.retryEnabled) return { ok: false, reason: '认证错误页的重试按钮不可点击' };
    if (!clickElement(retryPageState.retryButton)) return { ok: false, reason: '点击重试按钮失败' };
    await sleep(300);
    return {
      ok: true,
      reason: '已点击认证错误页重试按钮',
      textPreview: retryPageState.textPreview,
    };
  }

  /**
   * 处理后台发来的页面操作消息。
   *
   * @param {object} message 消息对象。
   * @returns {Promise<object>} 执行结果。
   */
  async function handleMessage(message = {}) {
    if (message.type === 'GET_AUTH_STATE') {
      return { ok: true, ...inspectLoginAuthState() };
    }
    if (message.type === 'LOGIN_WITH_EMAIL') {
      return loginWithEmail(message.email);
    }
    if (message.type === 'LOGIN_WITH_PASSWORD') {
      return loginWithPassword(message.password);
    }
    if (message.type === 'SUBMIT_VERIFICATION_CODE') {
      return submitVerificationCode(message.code);
    }
    if (message.type === 'CLICK_OAUTH_CONSENT') {
      return clickOAuthConsent();
    }
    if (message.type === 'CLICK_AUTH_RETRY') {
      return clickAuthRetry();
    }
    return { ok: false, reason: `未知内容脚本消息：${message.type || ''}` };
  }

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    handleMessage(message)
      .then(sendResponse)
      .catch((error) => sendResponse({ ok: false, reason: error?.message || String(error) }));
    return true;
  });
})();
