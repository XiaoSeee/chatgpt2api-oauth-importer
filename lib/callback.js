(function callbackModule(root, factory) {
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = factory();
    return;
  }
  root.CallbackUtils = factory();
})(typeof self !== 'undefined' ? self : globalThis, function createCallbackUtils() {
  /**
   * 判断 URL 是否为 chatgpt2api OAuth 所需的 OpenAI platform callback。
   *
   * @param {string} rawUrl 待检查 URL。
   * @returns {boolean} URL 来自 platform.openai.com/auth/callback 且包含 code。
   */
  function isPlatformOAuthCallbackUrl(rawUrl = '') {
    try {
      const parsed = new URL(String(rawUrl || ''));
      return parsed.protocol === 'https:'
        && parsed.hostname === 'platform.openai.com'
        && parsed.pathname === '/auth/callback'
        && Boolean(parsed.searchParams.get('code'));
    } catch {
      return false;
    }
  }

  /**
   * 从 OAuth URL 中提取 state 参数。
   *
   * authorize URL 与 callback URL 都会携带同一个 state。多账号连续导入时，
   * 复用标签页可能让页面短暂停留在上一轮 callback，因此必须用 state 区分
   * 当前账号和上一账号的授权结果。
   *
   * @param {string} rawUrl 待解析的 URL。
   * @returns {string} state 参数；无法解析时返回空字符串。
   */
  function getOAuthStateFromUrl(rawUrl = '') {
    try {
      const parsed = new URL(String(rawUrl || ''));
      return String(parsed.searchParams.get('state') || '').trim();
    } catch {
      return '';
    }
  }

  /**
   * 判断 callback URL 是否属于当前 OAuth 会话。
   *
   * expectedState 为空时只校验 callback 形态，便于兼容旧调用；传入 expectedState
   * 后会严格要求 callback URL 的 state 完全一致，避免旧 callback 被新账号误用。
   *
   * @param {string} rawUrl 待检查 URL。
   * @param {string} expectedState 当前 OAuth start 返回的 authorize URL 中的 state。
   * @returns {boolean} URL 是当前会话 callback 时返回 true。
   */
  function isExpectedOAuthCallbackUrl(rawUrl = '', expectedState = '') {
    if (!isPlatformOAuthCallbackUrl(rawUrl)) return false;
    const normalizedExpectedState = String(expectedState || '').trim();
    if (!normalizedExpectedState) return true;
    return getOAuthStateFromUrl(rawUrl) === normalizedExpectedState;
  }

  /**
   * 从 webNavigation 事件中提取当前认证标签页的 callback。
   *
   * @param {object} details webNavigation 事件详情。
   * @param {number} expectedTabId 当前认证标签页 ID。
   * @param {string} expectedState 当前 OAuth 会话的 state。
   * @returns {string} 匹配成功返回完整 URL，否则返回空字符串。
   */
  function getCallbackUrlFromNavigation(details, expectedTabId, expectedState = '') {
    if (!details || details.tabId !== expectedTabId) return '';
    if (typeof details.frameId === 'number' && details.frameId !== 0) return '';
    return isExpectedOAuthCallbackUrl(details.url, expectedState) ? details.url : '';
  }

  /**
   * 从 tabs.onUpdated 事件中提取当前认证标签页的 callback。
   *
   * @param {number} tabId 更新的标签页 ID。
   * @param {object} changeInfo tabs.onUpdated 的 changeInfo。
   * @param {object} tab tabs.onUpdated 的 tab。
   * @param {number} expectedTabId 当前认证标签页 ID。
   * @param {string} expectedState 当前 OAuth 会话的 state。
   * @returns {string} 匹配成功返回完整 URL，否则返回空字符串。
   */
  function getCallbackUrlFromTabUpdate(tabId, changeInfo = {}, tab = {}, expectedTabId, expectedState = '') {
    if (tabId !== expectedTabId) return '';
    const candidates = [changeInfo.url, tab.url].filter(Boolean);
    for (const candidate of candidates) {
      if (isExpectedOAuthCallbackUrl(candidate, expectedState)) return candidate;
    }
    return '';
  }

  return {
    isPlatformOAuthCallbackUrl,
    getOAuthStateFromUrl,
    isExpectedOAuthCallbackUrl,
    getCallbackUrlFromNavigation,
    getCallbackUrlFromTabUpdate,
  };
});
