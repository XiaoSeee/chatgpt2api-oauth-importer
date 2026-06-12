(function oauthApiModule(root, factory) {
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = factory();
    return;
  }
  root.OAuthApi = factory();
})(typeof self !== 'undefined' ? self : globalThis, function createOAuthApi() {
  /**
   * 拼接 API 路径，避免 host 尾斜杠造成双斜杠。
   *
   * @param {string} host chatgpt2api base URL。
   * @param {string} path API 路径。
   * @returns {string} 完整请求地址。
   */
  function joinApiUrl(host, path) {
    const base = String(host || '').replace(/\/+$/, '');
    const suffix = String(path || '').startsWith('/') ? String(path || '') : `/${path || ''}`;
    return `${base}${suffix}`;
  }

  /**
   * 从错误响应中提取可读信息。
   *
   * @param {Response|object} response fetch 响应对象。
   * @param {object|string|null} payload 响应体。
   * @returns {string} 错误信息。
   */
  function getErrorMessage(response, payload) {
    if (payload && typeof payload === 'object') {
      const detail = payload.detail;
      if (typeof detail === 'string') return detail;
      if (detail && typeof detail === 'object' && detail.error) return String(detail.error);
      if (payload.error) return String(payload.error);
      if (payload.message) return String(payload.message);
    }
    if (typeof payload === 'string' && payload.trim()) return payload.trim();
    return `请求失败：HTTP ${response.status || 0}`;
  }

  /**
   * 尽可能解析 JSON 响应；如果不是 JSON，则回退为文本。
   *
   * @param {Response} response fetch 响应对象。
   * @returns {Promise<object|string|null>} 解析后的响应体。
   */
  async function parseResponseBody(response) {
    const text = await response.text();
    if (!text) return null;
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  }

  /**
   * 发送带管理员 Key 的 JSON POST 请求。
   *
   * @param {object} options 请求参数。
   * @param {string} options.host chatgpt2api base URL。
   * @param {string} options.key 管理员 Key。
   * @param {string} options.path API 路径。
   * @param {object} options.body JSON 请求体。
   * @param {Function} [options.fetchImpl] 测试注入的 fetch。
   * @returns {Promise<object>} JSON 响应体。
   */
  async function postJson({ host, key, path, body, fetchImpl = fetch }) {
    const response = await fetchImpl(joinApiUrl(host, path), {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${key}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify(body || {}),
    });
    const payload = await parseResponseBody(response);
    if (!response.ok) {
      throw new Error(getErrorMessage(response, payload));
    }
    return payload || {};
  }

  /**
   * 发送带管理员 Key 的 JSON GET 请求。
   *
   * @param {object} options 请求参数。
   * @param {string} options.host chatgpt2api base URL。
   * @param {string} options.key 管理员 Key。
   * @param {string} options.path API 路径。
   * @param {Function} [options.fetchImpl] 测试注入的 fetch。
   * @returns {Promise<object|string|null>} 响应体。
   */
  async function getJson({ host, key, path, fetchImpl = fetch }) {
    const response = await fetchImpl(joinApiUrl(host, path), {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${key}`,
        Accept: 'application/json',
      },
    });
    const payload = await parseResponseBody(response);
    if (!response.ok) {
      throw new Error(getErrorMessage(response, payload));
    }
    return payload;
  }

  /**
   * 创建 OAuth 登录会话，并获取授权页地址。
   *
   * @param {object} options 请求参数。
   * @param {string} options.host chatgpt2api base URL。
   * @param {string} options.key 管理员 Key。
   * @param {string} options.email 邮箱提示。
   * @param {Function} [options.fetchImpl] 测试注入的 fetch。
   * @returns {Promise<{session_id:string,authorize_url:string,raw:object}>} OAuth 会话信息。
   */
  async function requestOAuthStart({ host, key, email, fetchImpl = fetch }) {
    const payload = await postJson({
      host,
      key,
      path: '/api/accounts/oauth/start',
      body: { email_hint: email },
      fetchImpl,
    });
    const sessionId = payload.session_id || payload.sessionId || payload.id || '';
    const authorizeUrl = payload.authorize_url || payload.authorizeUrl || payload.url || '';
    if (!sessionId || !authorizeUrl) {
      throw new Error('OAuth start 响应缺少 session_id 或 authorize_url');
    }
    return {
      session_id: sessionId,
      authorize_url: authorizeUrl,
      raw: payload,
    };
  }

  /**
   * 使用浏览器捕获到的 callback URL 完成 OAuth 导入。
   *
   * @param {object} options 请求参数。
   * @param {string} options.host chatgpt2api base URL。
   * @param {string} options.key 管理员 Key。
   * @param {string} options.sessionId OAuth 会话 ID。
   * @param {string} options.callback 完整 callback URL。
   * @param {Function} [options.fetchImpl] 测试注入的 fetch。
   * @returns {Promise<object>} 后端导入结果。
   */
  async function requestOAuthFinish({ host, key, sessionId, callback, fetchImpl = fetch }) {
    return postJson({
      host,
      key,
      path: '/api/accounts/oauth/finish',
      body: {
        session_id: sessionId,
        callback,
      },
      fetchImpl,
    });
  }

  return {
    joinApiUrl,
    getErrorMessage,
    parseResponseBody,
    postJson,
    getJson,
    requestOAuthStart,
    requestOAuthFinish,
  };
});
