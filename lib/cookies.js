(function cookiesModule(root, factory) {
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = factory();
    return;
  }
  root.CookieUtils = factory();
})(typeof self !== 'undefined' ? self : globalThis, function createCookieUtils() {
  const OPENAI_COOKIE_DOMAINS = [
    'chatgpt.com',
    'chat.openai.com',
    'openai.com',
    'auth.openai.com',
    'auth0.openai.com',
    'accounts.openai.com',
  ];

  /**
   * 归一化 Cookie 域名，便于和目标域做后缀匹配。
   *
   * @param {string} domain Cookie 中记录的 domain。
   * @returns {string} 小写且去掉前置点号的域名。
   */
  function normalizeCookieDomain(domain = '') {
    return String(domain || '').trim().replace(/^\.+/, '').toLowerCase();
  }

  /**
   * 判断某个 Cookie 是否属于 OpenAI/ChatGPT 登录链路。
   *
   * @param {chrome.cookies.Cookie|object} cookie Cookie 对象。
   * @returns {boolean} 属于目标域则返回 true。
   */
  function shouldClearOpenAiCookie(cookie) {
    const domain = normalizeCookieDomain(cookie?.domain);
    if (!domain) return false;
    return OPENAI_COOKIE_DOMAINS.some((target) => domain === target || domain.endsWith(`.${target}`));
  }

  /**
   * 构造去重 key，避免同一 Cookie 在多个查询域中重复删除。
   *
   * @param {object} cookie Cookie 对象。
   * @param {string} fallbackStoreId 查询 cookie store 时的兜底 storeId。
   * @returns {string} 可用于 Set 去重的 key。
   */
  function buildOpenAiCookieKey(cookie, fallbackStoreId = '') {
    return [
      cookie?.storeId || fallbackStoreId || '',
      cookie?.domain || '',
      cookie?.path || '',
      cookie?.name || '',
      cookie?.partitionKey ? JSON.stringify(cookie.partitionKey) : '',
    ].join('|');
  }

  /**
   * 根据 Chrome cookies.remove 约定构造删除 URL。
   *
   * @param {object} cookie Cookie 对象。
   * @returns {string} 用于删除 Cookie 的 URL。
   */
  function buildOpenAiCookieRemovalUrl(cookie) {
    const host = normalizeCookieDomain(cookie?.domain);
    const rawPath = String(cookie?.path || '/');
    const path = rawPath.startsWith('/') ? rawPath : `/${rawPath}`;
    const protocol = cookie?.secure === false ? 'http' : 'https';
    return `${protocol}://${host}${path}`;
  }

  /**
   * 查询所有目标域 Cookie。
   *
   * @param {typeof chrome} chromeApi Chrome API 对象，测试时可注入假实现。
   * @returns {Promise<object[]>} 待删除 Cookie 列表。
   */
  async function collectOpenAiCookies(chromeApi) {
    if (!chromeApi?.cookies?.getAll) return [];
    const stores = chromeApi.cookies.getAllCookieStores
      ? await chromeApi.cookies.getAllCookieStores()
      : [{ id: undefined }];
    const cookies = [];
    const seen = new Set();
    const queryDomains = Array.from(new Set(OPENAI_COOKIE_DOMAINS.map(normalizeCookieDomain)));

    for (const store of stores || [{ id: undefined }]) {
      const storeId = store?.id;
      for (const domain of queryDomains) {
        let batch = [];
        try {
          batch = await chromeApi.cookies.getAll(storeId ? { storeId, domain } : { domain });
        } catch {
          batch = [];
        }
        for (const cookie of batch || []) {
          if (!shouldClearOpenAiCookie(cookie)) continue;
          const key = buildOpenAiCookieKey(cookie, storeId);
          if (seen.has(key)) continue;
          seen.add(key);
          cookies.push(cookie);
        }
      }
    }

    return cookies;
  }

  /**
   * 删除单个 Cookie，并保留 storeId 和 partitionKey。
   *
   * @param {typeof chrome} chromeApi Chrome API 对象。
   * @param {object} cookie Cookie 对象。
   * @returns {Promise<boolean>} 删除成功返回 true。
   */
  async function removeOpenAiCookie(chromeApi, cookie) {
    if (!chromeApi?.cookies?.remove || !cookie?.name) return false;
    const details = {
      url: buildOpenAiCookieRemovalUrl(cookie),
      name: cookie.name,
    };
    if (cookie.storeId) details.storeId = cookie.storeId;
    if (cookie.partitionKey) details.partitionKey = cookie.partitionKey;

    try {
      const result = await chromeApi.cookies.remove(details);
      return Boolean(result);
    } catch {
      return false;
    }
  }

  /**
   * 批量清理 OpenAI/ChatGPT 登录链路 Cookie。
   *
   * @param {typeof chrome} chromeApi Chrome API 对象。
   * @returns {Promise<{found:number,removed:number}>} 查询和删除数量。
   */
  async function clearOpenAiCookies(chromeApi) {
    const cookies = await collectOpenAiCookies(chromeApi);
    let removed = 0;
    for (const cookie of cookies) {
      if (await removeOpenAiCookie(chromeApi, cookie)) removed += 1;
    }
    return { found: cookies.length, removed };
  }

  return {
    OPENAI_COOKIE_DOMAINS,
    normalizeCookieDomain,
    shouldClearOpenAiCookie,
    buildOpenAiCookieKey,
    buildOpenAiCookieRemovalUrl,
    collectOpenAiCookies,
    removeOpenAiCookie,
    clearOpenAiCookies,
  };
});
