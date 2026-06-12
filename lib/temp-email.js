(function tempEmailModule(root, factory) {
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = factory();
    return;
  }
  root.TempEmail = factory();
})(typeof self !== 'undefined' ? self : globalThis, function createTempEmailUtils() {
  const DEFAULT_MAIL_PAGE_SIZE = 20;
  const DEFAULT_MAX_ATTEMPTS = 30;
  const DEFAULT_INTERVAL_MS = 3000;
  const DEFAULT_TIME_FALLBACK_AFTER_ATTEMPTS = 5;
  const DEFAULT_TIME_FALLBACK_GRACE_MS = 2 * 60 * 1000;

  /**
   * 判断文本是否带 URL 协议。
   *
   * @param {string} value 待检查文本。
   * @returns {boolean} 已带协议返回 true。
   */
  function hasProtocol(value) {
    return /^[a-zA-Z][a-zA-Z\d+\-.]*:\/\//.test(String(value || ''));
  }

  /**
   * 归一化 Cloudflare Temp Email base URL。
   *
   * @param {string} rawValue 用户填写的 Temp API。
   * @returns {string} 可拼接接口路径的 base URL。
   */
  function normalizeTempApi(rawValue = '') {
    const value = String(rawValue || '').trim();
    if (!value) return '';
    const candidate = hasProtocol(value) ? value : `https://${value}`;
    try {
      const parsed = new URL(candidate);
      parsed.hash = '';
      parsed.search = '';
      const pathname = parsed.pathname === '/' ? '' : parsed.pathname.replace(/\/+$/, '');
      return `${parsed.origin}${pathname}`;
    } catch {
      return '';
    }
  }

  /**
   * 拼接 Temp Email API URL。
   *
   * @param {string} baseUrl Temp API base URL。
   * @param {string} path API 路径。
   * @returns {string} 完整 URL。
   */
  function joinUrl(baseUrl, path) {
    const base = normalizeTempApi(baseUrl);
    const suffix = String(path || '').trim();
    if (!base || !suffix) return base || '';
    return `${base}${suffix.startsWith('/') ? '' : '/'}${suffix}`;
  }

  /**
   * 读取 Cloudflare Temp Email 管理员密码。
   *
   * 旧版配置只有 tempAuth 一个字段，所以这里继续兼容 tempAuth/auth；
   * 新版配置可以额外提供 adminAuth，方便和站点访问密码分离。
   *
   * @param {object} config 配置对象。
   * @returns {string} 管理员鉴权值；未配置时返回空字符串。
   */
  function getAdminAuth(config = {}) {
    return String(config.tempAuth || config.adminAuth || config.auth || '').trim();
  }

  /**
   * 读取 Cloudflare Temp Email 站点访问密码。
   *
   * cloudflare_temp_email 的全局中间件会在启用私有站点密码时校验
   * x-custom-auth；该值和 x-admin-auth 可能完全不同。为了兼容旧配置，
   * 没有单独填写 tempCustomAuth/customAuth 时，会回退使用管理员密码。
   *
   * @param {object} config 配置对象。
   * @returns {string} 站点访问密码；未配置时返回空字符串。
   */
  function getCustomAuth(config = {}) {
    const explicit = String(config.tempCustomAuth || config.customAuth || config.siteAuth || '').trim();
    return explicit || getAdminAuth(config);
  }

  /**
   * 构造 Cloudflare Temp Email 管理端请求头。
   *
   * 管理端接口需要 x-admin-auth；如果部署启用了私有站点密码，还必须额外
   * 带 x-custom-auth。两者分离后，可以同时兼容 FlowPilot 的配置形态和
   * cloudflare_temp_email 官方中间件。
   *
   * @param {object} config 配置对象。
   * @param {boolean} [json=false] 是否发送 JSON 请求体。
   * @returns {object} fetch headers。
   */
  function buildHeaders(config = {}, json = false) {
    const adminAuth = getAdminAuth(config);
    const customAuth = getCustomAuth(config);
    const headers = { Accept: 'application/json' };
    if (adminAuth) headers['x-admin-auth'] = adminAuth;
    if (customAuth) headers['x-custom-auth'] = customAuth;
    if (json) headers['Content-Type'] = 'application/json';
    return headers;
  }

  /**
   * 构造 Cloudflare Temp Email 用户侧邮箱接口请求头。
   *
   * /api/parsed_mails 与 /api/mails 只接受地址 JWT 作为 Authorization；
   * 如果把管理员密码误塞进 Authorization 会得到 401，因此用户侧和管理侧
   * 请求头必须分开构造。
   *
   * @param {object} config 配置对象。
   * @param {string} jwt 当前邮箱地址 JWT。
   * @returns {object} fetch headers。
   */
  function buildUserHeaders(config = {}, jwt = '') {
    const headers = {
      Authorization: `Bearer ${jwt}`,
      Accept: 'application/json',
    };
    const customAuth = getCustomAuth(config);
    if (customAuth) headers['x-custom-auth'] = customAuth;
    return headers;
  }

  /**
   * 从未知响应结构中寻找邮件列表数组。
   *
   * @param {unknown} payload API 响应体。
   * @returns {unknown[]} 邮件行数组。
   */
  function getMailRows(payload) {
    if (Array.isArray(payload)) return payload;
    if (!payload || typeof payload !== 'object') return [];
    const keys = ['data', 'items', 'messages', 'mails', 'results', 'result', 'rows', 'list', 'hydra:member'];
    const queue = [payload];
    const seen = new Set();
    while (queue.length) {
      const current = queue.shift();
      if (!current || typeof current !== 'object' || seen.has(current)) continue;
      seen.add(current);
      for (const key of keys) {
        const candidate = current[key];
        if (Array.isArray(candidate)) return candidate;
        if (candidate && typeof candidate === 'object') queue.push(candidate);
      }
    }
    return [];
  }

  /**
   * 解析邮箱地址，兼容 "Name <mail@example.com>" 形式。
   *
   * @param {string} value 原始地址文本。
   * @returns {string} 小写邮箱地址。
   */
  function normalizeAddress(value = '') {
    const source = String(value || '').trim();
    if (!source) return '';
    const bracketMatch = source.match(/<\s*([^<>\s]+@[^<>\s]+)\s*>/);
    const directMatch = source.match(/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/i);
    return String(bracketMatch?.[1] || directMatch?.[0] || source).trim().toLowerCase();
  }

  /**
   * 深度收集对象中的文本候选值。
   *
   * @param {unknown} value 任意值。
   * @param {string[]} keys 如果传入，只读取这些字段。
   * @returns {string[]} 文本候选列表。
   */
  function collectTextCandidates(value, keys = []) {
    const results = [];
    const visit = (entry) => {
      if (entry === undefined || entry === null) return;
      if (typeof entry === 'string' || typeof entry === 'number') {
        const normalized = String(entry).trim();
        if (normalized) results.push(normalized);
        return;
      }
      if (Array.isArray(entry)) {
        entry.forEach(visit);
        return;
      }
      if (typeof entry === 'object') {
        const objectKeys = keys.length ? keys : Object.keys(entry);
        for (const key of objectKeys) {
          if (Object.prototype.hasOwnProperty.call(entry, key)) visit(entry[key]);
        }
      }
    };
    visit(value);
    return results;
  }

  /**
   * 返回第一条非空文本候选。
   *
   * @param {unknown[]} values 候选值列表。
   * @param {string[]} keys 对象字段白名单。
   * @returns {string} 第一条文本。
   */
  function firstTextCandidate(values, keys = []) {
    for (const value of values) {
      for (const candidate of collectTextCandidates(value, keys)) {
        if (candidate) return candidate;
      }
    }
    return '';
  }

  /**
   * 返回第一条非空原始值，用于日期这类需要保留 number 类型的字段。
   *
   * @param {unknown[]} values 候选值列表。
   * @returns {unknown} 第一条非空值。
   */
  function firstPresentValue(values = []) {
    for (const value of values) {
      if (value === undefined || value === null || value === '') continue;
      return value;
    }
    return '';
  }

  /**
   * 返回第一条非空字符串，跳过对象值。
   *
   * 这个工具和 FlowPilot 中的同名逻辑保持一致，用于从多个可能字段中
   * 取出 id、正文预览、时间等简单值。
   *
   * @param {unknown[]} values 候选值列表。
   * @returns {string} 第一条非空字符串。
   */
  function firstNonEmptyString(values = []) {
    for (const value of values) {
      if (value === undefined || value === null) continue;
      if (typeof value === 'object') continue;
      const normalized = String(value).trim();
      if (normalized) return normalized;
    }
    return '';
  }

  /**
   * 归一化正文文本，自动处理 HTML 标签。
   *
   * @param {string} value 原始正文。
   * @param {object} options 归一化选项。
   * @returns {string} 可用于验证码提取的纯文本。
   */
  function normalizeBodyText(value = '', options = {}) {
    const source = String(value || '').trim();
    if (!source) return '';
    const text = options.html || /<\/?[a-z][\s\S]*>/i.test(source)
      ? htmlToText(source)
      : source;
    return text.replace(/\s+/g, ' ').trim();
  }

  /**
   * 从多个候选正文中取第一条可用文本。
   *
   * @param {unknown[]} values 候选正文值。
   * @param {object} options 归一化选项。
   * @returns {string} 第一条正文文本。
   */
  function firstBodyTextCandidate(values = [], options = {}) {
    const keys = options.keys || [];
    for (const value of values) {
      const candidates = collectTextCandidates(value, keys);
      for (const candidate of candidates) {
        const normalized = normalizeBodyText(candidate, { html: options.html });
        if (normalized) return normalized;
      }
    }
    return '';
  }

  /**
   * 将 base64 文本解码为字节数组。
   *
   * @param {string} value base64 文本。
   * @returns {Uint8Array} 解码后的字节。
   */
  function base64ToBytes(value = '') {
    const normalized = String(value || '').replace(/\s+/g, '');
    if (typeof Buffer !== 'undefined') {
      return Uint8Array.from(Buffer.from(normalized, 'base64'));
    }
    const binary = atob(normalized);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) {
      bytes[index] = binary.charCodeAt(index);
    }
    return bytes;
  }

  /**
   * 将字节按指定字符集解码为字符串。
   *
   * @param {Uint8Array} bytes 字节数组。
   * @param {string} charset 字符集。
   * @returns {string} 解码后的文本。
   */
  function decodeBytesToString(bytes, charset = 'utf-8') {
    const encoding = String(charset || 'utf-8').trim().toLowerCase();
    try {
      return new TextDecoder(encoding).decode(bytes);
    } catch {
      return new TextDecoder('utf-8').decode(bytes);
    }
  }

  /**
   * 把 D1/JSON 中常见的 BLOB 形态转换成字节数组。
   *
   * @param {unknown} value raw_blob 字段值。
   * @returns {Uint8Array} 字节数组。
   */
  function rawBlobToBytes(value) {
    if (!value) return new Uint8Array();
    if (value instanceof Uint8Array) return value;
    if (value instanceof ArrayBuffer) return new Uint8Array(value);
    if (Array.isArray(value)) return Uint8Array.from(value);
    if (Array.isArray(value?.data)) return Uint8Array.from(value.data);
    if (typeof value === 'string') return base64ToBytes(value);
    return new Uint8Array();
  }

  /**
   * 解压 gzip 字节，优先使用浏览器原生 DecompressionStream。
   *
   * @param {Uint8Array} bytes gzip 字节数组。
   * @returns {Promise<string>} 解压后的文本，失败返回空字符串。
   */
  async function decompressGzipBytes(bytes) {
    if (!bytes?.length) return '';
    try {
      if (typeof DecompressionStream !== 'undefined'
        && typeof Blob !== 'undefined'
        && typeof Response !== 'undefined') {
        const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
        return await new Response(stream).text();
      }
    } catch {
      // 继续尝试 Node 测试环境中的 zlib 兜底。
    }

    try {
      if (typeof require === 'function' && typeof Buffer !== 'undefined') {
        const zlib = require('node:zlib');
        return zlib.gunzipSync(Buffer.from(bytes)).toString('utf8');
      }
    } catch {
      return '';
    }
    return '';
  }

  /**
   * 解析 raw_blob 字段，补齐 raw 邮件正文。
   *
   * @param {object[]} rows 邮件行。
   * @returns {Promise<object[]>} 补齐 raw 后的邮件行。
   */
  async function resolveRawBlobRows(rows = []) {
    return Promise.all((Array.isArray(rows) ? rows : []).map(async (row) => {
      if (!row || typeof row !== 'object') return row;
      if (typeof row.raw === 'string' && row.raw.trim()) return row;
      const rawBlob = row.raw_blob || row.rawBlob || row.raw_gzip || row.rawGzip;
      const bytes = rawBlobToBytes(rawBlob);
      const raw = await decompressGzipBytes(bytes);
      if (!raw) return row;
      const {
        raw_blob: _rawBlob,
        rawBlob: _rawBlobCamel,
        raw_gzip: _rawGzip,
        rawGzip: _rawGzipCamel,
        ...rest
      } = row;
      return { ...rest, raw };
    }));
  }

  /**
   * 解码 quoted-printable 文本为字节数组。
   *
   * @param {string} value quoted-printable 文本。
   * @param {object} options 解码选项。
   * @returns {Uint8Array} 解码后的字节。
   */
  function quotedPrintableToBytes(value = '', options = {}) {
    const source = String(value || '').replace(/=\r?\n/g, '');
    const bytes = [];
    for (let index = 0; index < source.length; index += 1) {
      const char = source[index];
      if (char === '=' && /^[0-9a-fA-F]{2}$/.test(source.slice(index + 1, index + 3))) {
        bytes.push(parseInt(source.slice(index + 1, index + 3), 16));
        index += 2;
      } else {
        const output = options.headerMode && char === '_' ? ' ' : char;
        for (const code of new TextEncoder().encode(output)) bytes.push(code);
      }
    }
    return Uint8Array.from(bytes);
  }

  /**
   * 解码 MIME encoded-word，例如 =?UTF-8?B?...?=。
   *
   * @param {string} value 原始 MIME 头文本。
   * @returns {string} 解码后的文本。
   */
  function decodeMimeEncodedWords(value = '') {
    return String(value || '').replace(/=\?([^?]+)\?([bBqQ])\?([^?]+)\?=/g, (_match, charset, encoding, encodedText) => {
      try {
        if (String(encoding).toUpperCase() === 'B') {
          return decodeBytesToString(base64ToBytes(encodedText), charset);
        }
        return decodeBytesToString(quotedPrintableToBytes(encodedText, { headerMode: true }), charset);
      } catch {
        return encodedText;
      }
    });
  }

  /**
   * 去掉 HTML 标签并解码常见实体。
   *
   * @param {string} html HTML 文本。
   * @returns {string} 纯文本。
   */
  function htmlToText(html = '') {
    return String(html || '')
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/p>/gi, '\n')
      .replace(/<[^>]+>/g, ' ')
      .replace(/&nbsp;/gi, ' ')
      .replace(/&amp;/gi, '&')
      .replace(/&lt;/gi, '<')
      .replace(/&gt;/gi, '>')
      .replace(/&quot;/gi, '"')
      .replace(/&#39;/g, "'")
      .replace(/&#x([0-9a-f]+);/gi, (_match, code) => {
        const value = parseInt(code, 16);
        return Number.isFinite(value) ? String.fromCodePoint(value) : ' ';
      })
      .replace(/&#(\d+);/g, (_match, code) => String.fromCharCode(Number(code)))
      .replace(/\s+/g, ' ')
      .trim();
  }

  /**
   * 将 raw MIME 拆成头和正文。
   *
   * @param {string} raw 原始邮件。
   * @returns {{headerText:string,bodyText:string}} 头和正文。
   */
  function splitRawMessage(raw = '') {
    const normalized = String(raw || '').replace(/\r\n/g, '\n');
    const separatorIndex = normalized.indexOf('\n\n');
    if (separatorIndex === -1) return { headerText: normalized, bodyText: '' };
    return {
      headerText: normalized.slice(0, separatorIndex),
      bodyText: normalized.slice(separatorIndex + 2),
    };
  }

  /**
   * 解析 raw MIME 头，支持折行。
   *
   * @param {string} headerText 头部文本。
   * @returns {Record<string,string>} 小写 header map。
   */
  function parseRawHeaders(headerText = '') {
    const headers = {};
    let currentName = '';
    for (const line of String(headerText || '').split('\n')) {
      if (!line) continue;
      if ((line.startsWith(' ') || line.startsWith('\t')) && currentName) {
        headers[currentName] += ` ${line.trim()}`;
        continue;
      }
      const separatorIndex = line.indexOf(':');
      if (separatorIndex <= 0) continue;
      currentName = line.slice(0, separatorIndex).trim().toLowerCase();
      headers[currentName] = line.slice(separatorIndex + 1).trim();
    }
    return headers;
  }

  /**
   * 解析 Content-Type 中的字符集。
   *
   * @param {string} contentType Content-Type 头。
   * @returns {string} 字符集。
   */
  function getCharset(contentType = '') {
    const match = String(contentType || '').match(/charset="?([^";\s]+)"?/i);
    return match?.[1] || 'utf-8';
  }

  /**
   * 解析 multipart 边界。
   *
   * @param {string} contentType Content-Type 头。
   * @returns {string} boundary 文本。
   */
  function getBoundary(contentType = '') {
    const match = String(contentType || '').match(/boundary="?([^";]+)"?/i);
    return match?.[1] || '';
  }

  /**
   * 按传输编码解码正文。
   *
   * @param {string} bodyText 正文文本。
   * @param {string} encoding Content-Transfer-Encoding。
   * @param {string} charset 字符集。
   * @returns {string} 解码后的正文。
   */
  function decodeTransferBody(bodyText = '', encoding = '', charset = 'utf-8') {
    const normalizedEncoding = String(encoding || '').trim().toLowerCase();
    try {
      if (normalizedEncoding === 'base64') {
        return decodeBytesToString(base64ToBytes(bodyText), charset);
      }
      if (normalizedEncoding === 'quoted-printable') {
        return decodeBytesToString(quotedPrintableToBytes(bodyText), charset);
      }
    } catch {
      return String(bodyText || '');
    }
    return String(bodyText || '');
  }

  /**
   * 从 raw MIME 中提取可检索文本。
   *
   * @param {string} raw 原始 MIME。
   * @returns {string} 包含头部和正文的文本。
   */
  function extractRawMimeText(raw = '') {
    const { headerText, bodyText } = splitRawMessage(raw);
    const headers = parseRawHeaders(headerText);
    const headerCandidates = [
      headers.subject,
      headers.from,
      headers.to,
      headers.date,
    ].filter(Boolean).map(decodeMimeEncodedWords);
    const contentType = headers['content-type'] || '';
    const boundary = getBoundary(contentType);
    const parts = [];

    if (/multipart\//i.test(contentType) && boundary) {
      const boundaryText = `--${boundary}`;
      for (const section of bodyText.split(boundaryText)) {
        const part = section.trim();
        if (!part || part === '--') continue;
        parts.push(extractRawMimeText(part.replace(/--$/, '')));
      }
    } else {
      const charset = getCharset(contentType);
      const decoded = decodeTransferBody(bodyText, headers['content-transfer-encoding'], charset);
      parts.push(/html/i.test(contentType) ? htmlToText(decoded) : decoded);
    }

    return [...headerCandidates, ...parts].join('\n').trim();
  }

  /**
   * 解析任意日期字段为时间戳。
   *
   * @param {unknown} value 日期字段。
   * @returns {number} 毫秒时间戳；无法解析返回 0。
   */
  function parseTimestamp(value) {
    if (value === undefined || value === null || value === '') return 0;
    if (typeof value === 'number') {
      return value > 10_000_000_000 ? value : value * 1000;
    }
    const parsed = Date.parse(String(value));
    return Number.isFinite(parsed) ? parsed : 0;
  }

  /**
   * 归一化单封邮件结构。
   *
   * @param {object} row API 返回的邮件行。
   * @returns {object} 统一邮件结构。
   */
  function normalizeMessage(row = {}) {
    const raw = firstTextCandidate([row.raw, row.rawMessage, row.source, row.mime, row.eml, row.message], [
      'raw',
      'source',
      'mime',
      'message',
      'content',
      'value',
    ]);
    const rawHeaders = raw ? parseRawHeaders(splitRawMessage(raw).headerText) : {};
    const subject = decodeMimeEncodedWords(firstTextCandidate([row.subject, row.title, rawHeaders.subject]));
    const from = normalizeAddress(decodeMimeEncodedWords(firstTextCandidate([
      row.from,
      row.sender,
      row.mail_from,
      row.mailFrom,
      row.from_email,
      row.fromEmail,
      row.sender_email,
      row.senderEmail,
      row.envelopeFrom,
      rawHeaders.from,
      row.source,
    ], ['emailAddress', 'address', 'email', 'value', 'name', 'from', 'sender'])));
    const recipients = collectTextCandidates(
      [
        row.to,
        row.recipient,
        row.recipients,
        row.original_recipient,
        row.originalRecipient,
        row.original_recipient_email,
        row.originalRecipientEmail,
        row.address,
        row.mail_address,
        row.mailAddress,
        row.email,
        row.mailTo,
        row.envelope_to,
        row.envelopeTo,
        row.receiver,
        row.receivers,
        rawHeaders.to,
      ],
      ['emailAddress', 'address', 'email', 'value', 'recipient', 'mailbox', 'to']
    ).map(normalizeAddress).filter(Boolean);
    const originalRecipient = normalizeAddress(firstTextCandidate([
      row.original_recipient,
      row.originalRecipient,
      row.original_recipient_email,
      row.originalRecipientEmail,
      row.envelope_to,
      row.envelopeTo,
    ], ['emailAddress', 'address', 'email', 'value', 'recipient', 'mailbox', 'to']));
    const bodyHtml = firstBodyTextCandidate([
      row.html_content,
      row.htmlContent,
      row.html_body,
      row.htmlBody,
      row.body_html,
      row.bodyHtml,
      row.content_html,
      row.contentHtml,
      row.raw_html,
      row.rawHtml,
      row.html,
    ], {
      html: true,
      keys: ['content', 'html', 'value', 'body'],
    });
    const bodyText = firstBodyTextCandidate([
      row.bodyPreview,
      row.snippet,
      row.text,
      row.text_content,
      row.textContent,
      row.preview,
      row.body,
      row.bodyText,
      row.textBody,
      row.content,
    ], {
      keys: ['content', 'text', 'plain', 'value', 'body', 'bodyPreview'],
    });
    const rawText = raw ? extractRawMimeText(raw) : '';
    const receivedTimestamp = parseTimestamp(firstPresentValue([
      rawHeaders.date,
      row.receivedDateTime,
      row.receivedAt,
      row.received_at,
      row.createdAt,
      row.created_at,
      row.updatedAt,
      row.updated_at,
      row.date,
      row.timestamp,
    ]));
    const bodyPreview = firstNonEmptyString([
      row.bodyPreview,
      row.preview,
      row.snippet,
      bodyText,
      bodyHtml,
      rawText,
      raw,
    ]).replace(/\s+/g, ' ').trim();

    return {
      id: firstNonEmptyString([row.id, row._id, row.messageId, row.mailId, row.mail_id, row.uid, row.message_id, row.msgid]),
      address: normalizeAddress(firstTextCandidate([
        row.address,
        row.mailbox,
        row.mail_address,
        row.mailAddress,
        row.email,
        row.recipient,
        row.to,
        rawHeaders.to,
      ], ['emailAddress', 'address', 'email', 'value', 'recipient', 'mailbox', 'to'])),
      originalRecipient,
      recipients: Array.from(new Set(recipients)),
      subject,
      from,
      bodyPreview,
      bodyText,
      bodyHtml,
      raw,
      rawText,
      receivedTimestamp,
      source: row,
    };
  }

  /**
   * 判断对象是否已经是本模块归一化后的邮件结构。
   *
   * cloudflare_temp_email 的 raw_mails 表也有 source 字段，含义通常是发件来源；
   * 不能仅凭 source 判断已归一化，否则会跳过 raw MIME 解析，导致主题、发件人和正文全空。
   *
   * @param {unknown} value 待检查的邮件对象。
   * @returns {boolean} 已归一化返回 true。
   */
  function isNormalizedMessage(value) {
    return Boolean(
      value
      && typeof value === 'object'
      && Array.isArray(value.recipients)
      && Object.prototype.hasOwnProperty.call(value, 'rawText')
      && Object.prototype.hasOwnProperty.call(value, 'bodyPreview')
      && Object.prototype.hasOwnProperty.call(value, 'receivedTimestamp')
    );
  }

  /**
   * 将原始 API 行转换为统一邮件结构。
   *
   * @param {object} row 原始邮件行或已归一化邮件。
   * @returns {object} 归一化后的邮件结构。
   */
  function toNormalizedMessage(row = {}) {
    if (isNormalizedMessage(row)) return row;
    return normalizeMessage(row);
  }

  /**
   * 汇总邮件中可用于验证码提取的文本。
   *
   * @param {object} message 归一化后的邮件。
   * @returns {string} 可检索文本。
   */
  function getMessageSearchText(message = {}) {
    return [
      message.subject,
      message.from,
      message.address,
      message.originalRecipient,
      message.recipients?.join(' '),
      message.bodyPreview,
      message.bodyText,
      htmlToText(message.bodyHtml || ''),
      message.rawText,
    ].filter(Boolean).join('\n');
  }

  /**
   * 从文本中提取 6 位验证码。
   *
   * @param {string} text 邮件文本。
   * @returns {string} 验证码；没有返回空字符串。
   */
  function extractVerificationCode(text = '') {
    const source = String(text || '');
    const preferred = source.match(/(?:code|verification|verify|log-?in\s+code|enter\s+this\s+code|验证码|校验码|安全码|代码)[^\d]{0,40}(?<!\d)(\d{6})(?!\d)/i);
    if (preferred) return preferred[1];
    const fallback = source.match(/(?<!\d)(\d{6})(?!\d)/);
    return fallback?.[1] || '';
  }

  /**
   * 判断邮件是否投递给当前邮箱。
   *
   * @param {object} message 归一化后的邮件。
   * @param {string} targetEmail 当前登录邮箱。
   * @returns {boolean} 匹配当前邮箱返回 true。
   */
  function matchesTargetEmail(message, targetEmail) {
    const target = normalizeAddress(targetEmail);
    if (!target) return false;
    const recipients = [
      message.address,
      message.originalRecipient,
      ...(Array.isArray(message.recipients) ? message.recipients : []),
      normalizeAddress(firstTextCandidate([
        message.source?.to,
        message.source?.recipient,
        message.source?.original_recipient,
        message.source?.originalRecipient,
        message.source?.mail_address,
        message.source?.mailAddress,
        message.source?.email,
      ], ['emailAddress', 'address', 'email', 'value', 'recipient', 'mailbox', 'to'])),
    ].map(normalizeAddress).filter(Boolean);
    if (!recipients.length) return true;
    return recipients.some((recipient) => recipient === target);
  }

  /**
   * 判断邮件是否来自 OpenAI/ChatGPT 登录链路。
   *
   * @param {object} message 归一化后的邮件。
   * @returns {boolean} 相关邮件返回 true。
   */
  function isOpenAiRelatedMessage(message) {
    const text = [
      message.from,
      message.subject,
      message.bodyPreview,
      message.bodyText,
      message.bodyHtml,
      message.rawText,
    ].filter(Boolean).join(' ').toLowerCase();
    return /openai|chatgpt|auth0|noreply|verify|verification|login code|验证码|代码/.test(text);
  }

  /**
   * 从邮件列表中挑选最新的可用验证码邮件。
   *
   * @param {object[]} rows 原始或归一化邮件列表。
   * @param {object} options 过滤选项。
   * @param {string} options.targetEmail 当前邮箱。
   * @param {number} options.afterTimestamp 本轮开始时间。
   * @returns {{code:string,message:object}|null} 找到验证码则返回结果。
   */
  function pickVerificationMessage(rows = [], options = {}) {
    const afterTimestamp = Number(options.afterTimestamp || 0);
    const requireFreshTimestamp = Boolean(options.requireFreshTimestamp && afterTimestamp);
    const messages = (Array.isArray(rows) ? rows : [])
      .map(toNormalizedMessage)
      .sort((a, b) => (b.receivedTimestamp || 0) - (a.receivedTimestamp || 0));

    for (const message of messages) {
      if (!matchesTargetEmail(message, options.targetEmail)) continue;
      const code = extractVerificationCode(getMessageSearchText(message));
      if (!code) continue;
      if (requireFreshTimestamp && !message.receivedTimestamp) continue;
      if (message.receivedTimestamp && afterTimestamp && message.receivedTimestamp < afterTimestamp) continue;
      if (!options.allowAnyCode && !isOpenAiRelatedMessage(message)) continue;
      return { code, message };
    }
    return null;
  }

  /**
   * 用 FlowPilot 同款思路做验证码匹配回退。
   *
   * 第一轮严格要求时间和 OpenAI/ChatGPT 相关特征；第二轮允许目标邮箱内的
   * 任意 6 位验证码；第三轮忽略服务端时间戳，用于处理时区或缺失时间字段。
   *
   * @param {object[]} rows 原始或归一化邮件列表。
   * @param {object} options 过滤选项。
   * @returns {{match:object|null,usedRelaxedFilters:boolean,usedTimeFallback:boolean}} 匹配结果。
   */
  function pickVerificationMessageWithFallback(rows = [], options = {}) {
    const strict = pickVerificationMessage(rows, {
      ...options,
      allowAnyCode: false,
    });
    if (strict) {
      return { match: strict, usedRelaxedFilters: false, usedTimeFallback: false };
    }

    const relaxed = pickVerificationMessage(rows, {
      ...options,
      allowAnyCode: true,
    });
    if (relaxed) {
      return { match: relaxed, usedRelaxedFilters: true, usedTimeFallback: false };
    }

    if (options.allowTimeFallback === false) {
      return { match: null, usedRelaxedFilters: false, usedTimeFallback: false };
    }

    const timeFallback = pickVerificationMessage(rows, {
      ...options,
      afterTimestamp: Number(options.timeFallbackFloorTimestamp || 0),
      requireFreshTimestamp: false,
      allowAnyCode: true,
    });
    return {
      match: timeFallback || null,
      usedRelaxedFilters: Boolean(timeFallback),
      usedTimeFallback: Boolean(timeFallback),
    };
  }

  /**
   * 生成最近邮件样本，便于侧边栏日志排查字段解析和过滤问题。
   *
   * @param {object[]} rows 原始或归一化邮件列表。
   * @param {number} limit 输出数量。
   * @returns {string} 简短样本。
   */
  function summarizeMessagesForLog(rows = [], limit = 3) {
    return (Array.isArray(rows) ? rows : [])
      .map(toNormalizedMessage)
      .sort((left, right) => (right.receivedTimestamp || 0) - (left.receivedTimestamp || 0))
      .slice(0, limit)
      .map((message) => {
        const receivedAt = message.receivedTimestamp
          ? new Date(message.receivedTimestamp).toISOString()
          : '未知时间';
        const sender = message.from || '未知发件人';
        const subject = message.subject || '无主题';
        const address = message.address || message.originalRecipient || message.recipients?.[0] || '未知收件人';
        const preview = String(message.bodyPreview || message.bodyText || message.rawText || '')
          .replace(/\s+/g, ' ')
          .trim()
          .slice(0, 100);
        const code = extractVerificationCode(getMessageSearchText(message)) || '未提取';
        return `[${address}] ${receivedAt} | ${sender} | ${subject} | code=${code} | ${preview}`;
      })
      .join(' || ');
  }

  /**
   * 输出原始邮件行的字段摘要，帮助定位不同部署版本的响应结构。
   *
   * @param {object[]} rows 原始邮件行。
   * @param {number} limit 输出数量。
   * @returns {string} 字段摘要。
   */
  function summarizeRowShapesForLog(rows = [], limit = 3) {
    return (Array.isArray(rows) ? rows : [])
      .slice(0, limit)
      .map((row, index) => {
        if (!row || typeof row !== 'object') return `#${index + 1}: ${typeof row}`;
        const keys = Object.keys(row).slice(0, 12).join(',');
        const rawLength = typeof row.raw === 'string' ? row.raw.length : 0;
        const rawBlobLength = rawBlobToBytes(row.raw_blob || row.rawBlob || row.raw_gzip || row.rawGzip).length;
        const textLength = String(row.text || row.body || row.bodyText || row.text_content || row.textContent || '').length;
        const htmlLength = String(row.html || row.body_html || row.bodyHtml || row.html_content || row.htmlContent || '').length;
        const subject = firstNonEmptyString([row.subject, row.title]).slice(0, 40);
        return `#${index + 1}: keys=${keys || '-'} raw=${rawLength} rawBlob=${rawBlobLength} text=${textLength} html=${htmlLength} subject=${subject || '-'}`;
      })
      .join(' || ');
  }

  /**
   * 压缩文本用于日志输出。
   *
   * @param {unknown} value 任意可转成文本的值。
   * @param {number} limit 最大输出长度。
   * @returns {string} 去掉连续空白后的短文本。
   */
  function previewForLog(value = '', limit = 120) {
    return String(value || '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, limit);
  }

  /**
   * 将时间戳格式化为适合日志排查的 ISO 文本。
   *
   * @param {number} timestamp 毫秒时间戳。
   * @returns {string} ISO 时间文本；无有效时间时返回短横线。
   */
  function formatTimestampForLog(timestamp) {
    return timestamp ? new Date(timestamp).toISOString() : '-';
  }

  /**
   * 把接口响应体转换为短日志文本。
   *
   * @param {unknown} payload fetch 响应体。
   * @param {number} limit 最大输出长度。
   * @returns {string} 可读响应摘要。
   */
  function describePayloadForLog(payload, limit = 180) {
    if (payload === undefined || payload === null || payload === '') return '';
    try {
      if (typeof payload === 'object') {
        return previewForLog(JSON.stringify(payload), limit);
      }
    } catch {
      return previewForLog(String(payload), limit);
    }
    return previewForLog(payload, limit);
  }

  /**
   * 生成 HTTP 错误摘要，保留状态码和短响应体。
   *
   * @param {string} label 接口名称。
   * @param {number} status HTTP 状态码。
   * @param {unknown} payload 响应体。
   * @returns {string} 错误摘要。
   */
  function describeHttpError(label, status, payload) {
    const payloadText = describePayloadForLog(payload);
    return payloadText ? `${label} HTTP ${status}：${payloadText}` : `${label} HTTP ${status}`;
  }

  /**
   * 分析单封邮件没有被选中的原因。
   *
   * @param {object} message 归一化后的邮件。
   * @param {object} options 过滤选项。
   * @returns {string} 命中或被过滤的原因。
   */
  function getMessageDecisionReason(message, options = {}) {
    const afterTimestamp = Number(options.afterTimestamp || 0);
    const requireFreshTimestamp = Boolean(options.requireFreshTimestamp && afterTimestamp);
    const code = extractVerificationCode(getMessageSearchText(message));
    if (!matchesTargetEmail(message, options.targetEmail)) return '收件人不匹配';
    if (!code) return '未提取到6位码';
    if (requireFreshTimestamp && !message.receivedTimestamp) return '缺少邮件时间，暂不使用';
    if (message.receivedTimestamp && afterTimestamp && message.receivedTimestamp < afterTimestamp) {
      return `早于本轮开始时间(${formatTimestampForLog(message.receivedTimestamp)} < ${formatTimestampForLog(afterTimestamp)})`;
    }
    if (!isOpenAiRelatedMessage(message)) return '缺少OpenAI相关特征';
    return '严格规则可命中';
  }

  /**
   * 输出邮件解析诊断，定位字段形态、MIME 解析和过滤条件问题。
   *
   * @param {object[]} rows 原始或归一化邮件列表。
   * @param {object} options 诊断选项。
   * @param {number} limit 最大输出邮件数量。
   * @returns {string} 诊断摘要。
   */
  function summarizeMessageDiagnosticsForLog(rows = [], options = {}, limit = 3) {
    return (Array.isArray(rows) ? rows : [])
      .slice(0, limit)
      .map((row, index) => {
        const message = toNormalizedMessage(row);
        const originalRow = isNormalizedMessage(row) && row?.source && typeof row.source === 'object'
          ? row.source
          : row;
        const rawDate = message.raw ? parseRawHeaders(splitRawMessage(message.raw).headerText).date : '';
        const rawDateTimestamp = parseTimestamp(rawDate);
        const dbDateValue = firstPresentValue([
          originalRow?.receivedDateTime,
          originalRow?.receivedAt,
          originalRow?.received_at,
          originalRow?.createdAt,
          originalRow?.created_at,
          originalRow?.updatedAt,
          originalRow?.updated_at,
          originalRow?.date,
          originalRow?.timestamp,
        ]);
        const dbDateTimestamp = parseTimestamp(dbDateValue);
        const afterTimestamp = Number(options.afterTimestamp || 0);
        const rawKeys = row && typeof row === 'object' ? Object.keys(row).slice(0, 16).join(',') : typeof row;
        const rawLength = typeof row?.raw === 'string' ? row.raw.length : 0;
        const sourcePreview = row && typeof row === 'object' && typeof row.source !== 'object'
          ? previewForLog(row.source, 60)
          : '';
        const code = extractVerificationCode(getMessageSearchText(message)) || '未提取';
        const receivedAt = formatTimestampForLog(message.receivedTimestamp);
        const reason = getMessageDecisionReason(message, options);
        const preview = previewForLog(message.bodyPreview || message.bodyText || message.rawText || '', 90);
        return [
          `#${index + 1}`,
          `reason=${reason}`,
          `id=${message.id || '-'}`,
          `addr=${message.address || message.originalRecipient || message.recipients?.[0] || '-'}`,
          `time=${receivedAt}`,
          `after=${formatTimestampForLog(afterTimestamp)}`,
          `rawDate=${formatTimestampForLog(rawDateTimestamp)}${rawDate ? `(${previewForLog(rawDate, 48)})` : ''}`,
          `dbDate=${formatTimestampForLog(dbDateTimestamp)}${dbDateValue ? `(${previewForLog(dbDateValue, 48)})` : ''}`,
          `from=${message.from || '-'}`,
          `subject=${message.subject || '-'}`,
          `code=${code}`,
          `rawLen=${rawLength}`,
          `rawTextLen=${String(message.rawText || '').length}`,
          `keys=${rawKeys || '-'}`,
          sourcePreview ? `source=${sourcePreview}` : '',
          preview ? `preview=${preview}` : '',
        ].filter(Boolean).join(' | ');
      })
      .join(' || ');
  }

  /**
   * 读取 JSON 响应。
   *
   * @param {Response} response fetch 响应。
   * @returns {Promise<unknown>} JSON 或文本。
   */
  async function readResponse(response) {
    const text = await response.text();
    if (!text) return null;
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  }

  /**
   * 构造邮件列表查询 URL。
   *
   * @param {object} config Temp Email 配置。
   * @param {object} options 查询参数。
   * @returns {string} 完整查询 URL。
   */
  function buildMailListUrl(config = {}, options = {}) {
    const limit = Number(options.limit || DEFAULT_MAIL_PAGE_SIZE);
    const address = String(options.email || options.address || '').trim();
    const url = new URL(joinUrl(config.tempApi || config.baseUrl, '/admin/mails'));
    url.searchParams.set('limit', String(limit));
    url.searchParams.set('offset', String(Number(options.offset || 0)));
    if (address) url.searchParams.set('address', address);
    return url.toString();
  }

  /**
   * 获取邮件列表。
   *
   * @param {object} config Temp Email 配置。
   * @param {object} options 查询选项。
   * @returns {Promise<object[]>} 原始邮件行。
   */
  async function fetchMailList(config = {}, options = {}) {
    const fetchImpl = options.fetchImpl || fetch;
    const response = await fetchImpl(buildMailListUrl(config, options), {
      method: 'GET',
      headers: buildHeaders(config),
    });
    const payload = await readResponse(response);
    if (!response.ok) {
      throw new Error(`Temp Email 列表请求失败：${describeHttpError('/admin/mails', response.status, payload)}`);
    }
    return resolveRawBlobRows(getMailRows(payload));
  }

  /**
   * 从常见响应结构中读取邮箱 JWT。
   *
   * @param {unknown} payload API 响应体。
   * @returns {string} JWT 或空字符串。
   */
  function getJwtFromPayload(payload) {
    return firstNonEmptyString([
      payload?.jwt,
      payload?.token,
      payload?.access_token,
      payload?.data?.jwt,
      payload?.data?.token,
      payload?.item?.jwt,
      payload?.item?.token,
    ]);
  }

  /**
   * 从地址列表响应中找到当前邮箱的地址记录。
   *
   * @param {unknown} payload 地址列表响应体。
   * @param {string} email 当前邮箱。
   * @returns {object|null} 地址记录。
   */
  function findAddressRecord(payload, email) {
    const target = normalizeAddress(email);
    const rows = getMailRows(payload);
    return rows.find((row) => {
      const address = normalizeAddress(firstTextCandidate([
        row?.name,
        row?.address,
        row?.email,
        row?.mail_address,
      ]));
      return address === target;
    }) || null;
  }

  /**
   * 尝试用 Admin Auth 为当前邮箱换取用户接口 JWT。
   *
   * 兼容两类 Cloudflare Temp Email 部署：修改版的 /admin/get_address，
   * 以及原版的 /admin/address + /admin/show_password/:id。
   *
   * @param {object} config Temp Email 配置。
   * @param {string} email 当前邮箱。
   * @param {object} options 请求选项。
   * @returns {Promise<{jwt:string,errors:string[]}>} JWT 和非致命错误。
   */
  async function fetchAddressJwt(config = {}, email = '', options = {}) {
    const fetchImpl = options.fetchImpl || fetch;
    const errors = [];
    const baseUrl = config.tempApi || config.baseUrl;

    try {
      const response = await fetchImpl(joinUrl(baseUrl, '/admin/get_address'), {
        method: 'POST',
        headers: buildHeaders(config, true),
        body: JSON.stringify({ address: email }),
      });
      const payload = await readResponse(response);
      if (response.ok) {
        const jwt = getJwtFromPayload(payload);
        if (jwt) return { jwt, errors };
        errors.push('/admin/get_address 未返回 jwt');
      } else {
        errors.push(describeHttpError('/admin/get_address', response.status, payload));
      }
    } catch (error) {
      errors.push(`/admin/get_address ${error?.message || String(error)}`);
    }

    try {
      const addressUrl = new URL(joinUrl(baseUrl, '/admin/address'));
      addressUrl.searchParams.set('limit', '100');
      addressUrl.searchParams.set('offset', '0');
      addressUrl.searchParams.set('query', email);
      const listResponse = await fetchImpl(addressUrl.toString(), {
        method: 'GET',
        headers: buildHeaders(config),
      });
      const listPayload = await readResponse(listResponse);
      if (!listResponse.ok) {
        errors.push(describeHttpError('/admin/address', listResponse.status, listPayload));
        return { jwt: '', errors };
      }

      const record = findAddressRecord(listPayload, email);
      const id = firstNonEmptyString([record?.id, record?.address_id, record?.addressId]);
      if (!id) {
        errors.push(`/admin/address 未找到当前邮箱记录，响应摘要：${summarizeRowShapesForLog(getMailRows(listPayload), 5) || describePayloadForLog(listPayload) || '空响应'}`);
        return { jwt: '', errors };
      }

      const jwtResponse = await fetchImpl(joinUrl(baseUrl, `/admin/show_password/${encodeURIComponent(id)}`), {
        method: 'GET',
        headers: buildHeaders(config),
      });
      const jwtPayload = await readResponse(jwtResponse);
      if (jwtResponse.ok) {
        const jwt = getJwtFromPayload(jwtPayload);
        if (jwt) return { jwt, errors };
        errors.push('/admin/show_password 未返回 jwt');
      } else {
        errors.push(describeHttpError('/admin/show_password', jwtResponse.status, jwtPayload));
      }
    } catch (error) {
      errors.push(`/admin/address ${error?.message || String(error)}`);
    }

    return { jwt: '', errors };
  }

  /**
   * 使用邮箱 JWT 查询用户侧邮件列表。
   *
   * parsed_mails 会由服务端解析 raw MIME，优先使用；如果部署版本没有该接口，
   * 再回退到 /api/mails 的 raw 邮件列表。
   *
   * @param {object} config Temp Email 配置。
   * @param {object} options 查询选项。
   * @returns {Promise<{rows:object[],errors:string[],source:string}>} 邮件列表和来源。
   */
  async function fetchUserMailList(config = {}, options = {}) {
    const fetchImpl = options.fetchImpl || fetch;
    const email = options.email || options.address || '';
    const jwtResult = await fetchAddressJwt(config, email, { fetchImpl });
    if (!jwtResult.jwt) {
      return { rows: [], errors: jwtResult.errors, source: '' };
    }

    const errors = [...jwtResult.errors];
    const paths = ['/api/parsed_mails', '/api/mails'];
    for (const path of paths) {
      try {
        const url = new URL(joinUrl(config.tempApi || config.baseUrl, path));
        url.searchParams.set('limit', String(Number(options.limit || DEFAULT_MAIL_PAGE_SIZE)));
        url.searchParams.set('offset', String(Number(options.offset || 0)));
        const response = await fetchImpl(url.toString(), {
          method: 'GET',
          headers: buildUserHeaders(config, jwtResult.jwt),
        });
        const payload = await readResponse(response);
        if (!response.ok) {
          errors.push(describeHttpError(path, response.status, payload));
          continue;
        }
        const rows = await resolveRawBlobRows(getMailRows(payload).map((row) => ({
          ...row,
          address: row?.address || row?.mail_address || row?.mailAddress || row?.email || email,
        })));
        return { rows, errors, source: path };
      } catch (error) {
        errors.push(`${path} ${error?.message || String(error)}`);
      }
    }

    return { rows: [], errors, source: '' };
  }

  /**
   * 获取邮件详情。
   *
   * @param {object} config Temp Email 配置。
   * @param {string} id 邮件 ID。
   * @param {object} options 请求选项。
   * @returns {Promise<object|null>} 邮件详情。
   */
  async function fetchMailDetail(config = {}, id = '', options = {}) {
    if (!id) return null;
    const fetchImpl = options.fetchImpl || fetch;
    const response = await fetchImpl(joinUrl(config.tempApi || config.baseUrl, `/admin/mails/${encodeURIComponent(id)}`), {
      method: 'GET',
      headers: buildHeaders(config),
    });
    const payload = await readResponse(response);
    if (!response.ok) {
      throw new Error(`Temp Email 详情请求失败：${describeHttpError('/admin/mails/:id', response.status, payload)}`);
    }
    if (Array.isArray(payload)) return payload[0] || null;
    if (payload && typeof payload === 'object') {
      return payload.data || payload.item || payload.message || payload.mail || payload;
    }
    return null;
  }

  /**
   * 等待指定毫秒。
   *
   * @param {number} ms 等待时间。
   * @returns {Promise<void>} 等待完成。
   */
  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  /**
   * 轮询 Temp Email 验证码。
   *
   * @param {object} config Temp Email 配置。
   * @param {object} options 轮询选项。
   * @returns {Promise<{code:string,message:object,attempt:number}>} 验证码结果。
   */
  async function pollTempEmailCode(config = {}, options = {}) {
    const maxAttempts = Number(options.maxAttempts || DEFAULT_MAX_ATTEMPTS);
    const intervalMs = Number(options.intervalMs ?? DEFAULT_INTERVAL_MS);
    const email = options.email;
    const afterTimestamp = Number(options.afterTimestamp || 0);
    const timeFallbackAfterAttempts = Number(options.timeFallbackAfterAttempts || DEFAULT_TIME_FALLBACK_AFTER_ATTEMPTS);
    const timeFallbackGraceMs = Number(options.timeFallbackGraceMs ?? DEFAULT_TIME_FALLBACK_GRACE_MS);
    const fetchImpl = options.fetchImpl || fetch;

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      if (typeof options.shouldStop === 'function' && options.shouldStop()) {
        throw new Error('已停止验证码轮询');
      }
      if (typeof options.onAttempt === 'function') {
        options.onAttempt(attempt, maxAttempts);
      }

      const rows = await fetchMailList(config, { email, fetchImpl, limit: options.limit || DEFAULT_MAIL_PAGE_SIZE });
      const allowTimeFallback = attempt >= timeFallbackAfterAttempts;
      const timeFallbackFloorTimestamp = afterTimestamp
        ? Math.max(0, afterTimestamp - Math.max(0, timeFallbackGraceMs))
        : 0;
      const filterOptions = {
        targetEmail: email,
        afterTimestamp,
        requireFreshTimestamp: true,
        allowTimeFallback,
        timeFallbackFloorTimestamp,
      };
      const direct = pickVerificationMessageWithFallback(rows, filterOptions);
      if (typeof options.onMessages === 'function') {
        options.onMessages({
          attempt,
          rows,
          sample: summarizeMessagesForLog(rows),
          shape: summarizeRowShapesForLog(rows),
          diagnostics: summarizeMessageDiagnosticsForLog(rows, filterOptions),
          timeFallbackEnabled: allowTimeFallback,
          timeFallbackAfterAttempts,
          timeFallbackGraceMs,
          usedRelaxedFilters: direct.usedRelaxedFilters,
          usedTimeFallback: direct.usedTimeFallback,
        });
      }
      if (direct.match) {
        return {
          ...direct.match,
          attempt,
          usedRelaxedFilters: direct.usedRelaxedFilters,
          usedTimeFallback: direct.usedTimeFallback,
        };
      }

      const userMailResult = await fetchUserMailList(config, {
        email,
        fetchImpl,
        limit: options.limit || DEFAULT_MAIL_PAGE_SIZE,
      });
      if (userMailResult.rows.length) {
        const userPicked = pickVerificationMessageWithFallback(userMailResult.rows, filterOptions);
        if (typeof options.onMessages === 'function') {
          options.onMessages({
            attempt,
            rows: userMailResult.rows,
            sample: summarizeMessagesForLog(userMailResult.rows),
            shape: summarizeRowShapesForLog(userMailResult.rows),
            diagnostics: summarizeMessageDiagnosticsForLog(userMailResult.rows, filterOptions),
            source: userMailResult.source,
            timeFallbackEnabled: allowTimeFallback,
            timeFallbackAfterAttempts,
            timeFallbackGraceMs,
            usedRelaxedFilters: userPicked.usedRelaxedFilters,
            usedTimeFallback: userPicked.usedTimeFallback,
          });
        }
        if (userPicked.match) {
          return {
            ...userPicked.match,
            attempt,
            usedRelaxedFilters: userPicked.usedRelaxedFilters,
            usedTimeFallback: userPicked.usedTimeFallback,
          };
        }
      }

      let detailRows = [];
      if (options.enableAdminDetail === true) {
        const normalizedRows = rows.map(normalizeMessage);
        for (const message of normalizedRows) {
          if (!message.id) continue;
          if (!matchesTargetEmail(message, email)) continue;
          try {
            const detail = await fetchMailDetail(config, message.id, { fetchImpl });
            if (!detail) continue;
            detailRows.push(detail);
            const picked = pickVerificationMessageWithFallback([detail], filterOptions);
            if (picked.match) {
              return {
                ...picked.match,
                attempt,
                usedRelaxedFilters: picked.usedRelaxedFilters,
                usedTimeFallback: picked.usedTimeFallback,
              };
            }
          } catch (error) {
            if (typeof options.onDetailError === 'function') {
              options.onDetailError({ attempt, id: message.id, error });
            }
          }
        }
      }

      if (typeof options.onMiss === 'function') {
        options.onMiss({
          attempt,
          rows,
          detailRows,
          userRows: userMailResult.rows,
          userSource: userMailResult.source,
          userErrors: userMailResult.errors,
          shape: summarizeRowShapesForLog(rows),
          userShape: summarizeRowShapesForLog(userMailResult.rows),
          diagnostics: summarizeMessageDiagnosticsForLog(detailRows.length ? detailRows : rows, filterOptions),
          userDiagnostics: summarizeMessageDiagnosticsForLog(userMailResult.rows, filterOptions),
          timeFallbackEnabled: allowTimeFallback,
          timeFallbackAfterAttempts,
          timeFallbackGraceMs,
          sample: summarizeMessagesForLog(detailRows.length ? detailRows : (userMailResult.rows.length ? userMailResult.rows : rows)),
        });
      }

      if (attempt < maxAttempts && intervalMs > 0) {
        await sleep(intervalMs);
      }
    }

    throw new Error(`在 ${maxAttempts} 次轮询内没有收到 ${email} 的 OpenAI 验证码`);
  }

  return {
    DEFAULT_MAIL_PAGE_SIZE,
    DEFAULT_MAX_ATTEMPTS,
    DEFAULT_INTERVAL_MS,
    DEFAULT_TIME_FALLBACK_AFTER_ATTEMPTS,
    DEFAULT_TIME_FALLBACK_GRACE_MS,
    normalizeTempApi,
    joinUrl,
    getAdminAuth,
    getCustomAuth,
    buildHeaders,
    buildUserHeaders,
    getMailRows,
    normalizeAddress,
    collectTextCandidates,
    firstTextCandidate,
    firstPresentValue,
    firstNonEmptyString,
    normalizeBodyText,
    firstBodyTextCandidate,
    base64ToBytes,
    decodeBytesToString,
    rawBlobToBytes,
    decompressGzipBytes,
    resolveRawBlobRows,
    quotedPrintableToBytes,
    decodeMimeEncodedWords,
    htmlToText,
    splitRawMessage,
    parseRawHeaders,
    extractRawMimeText,
    parseTimestamp,
    normalizeMessage,
    isNormalizedMessage,
    toNormalizedMessage,
    getMessageSearchText,
    extractVerificationCode,
    matchesTargetEmail,
    isOpenAiRelatedMessage,
    pickVerificationMessage,
    pickVerificationMessageWithFallback,
    summarizeMessagesForLog,
    summarizeRowShapesForLog,
    previewForLog,
    describePayloadForLog,
    describeHttpError,
    getMessageDecisionReason,
    summarizeMessageDiagnosticsForLog,
    readResponse,
    buildMailListUrl,
    fetchMailList,
    getJwtFromPayload,
    findAddressRecord,
    fetchAddressJwt,
    fetchUserMailList,
    fetchMailDetail,
    sleep,
    pollTempEmailCode,
  };
});
