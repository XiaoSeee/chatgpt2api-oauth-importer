(function configModule(root, factory) {
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = factory();
    return;
  }
  root.ConfigUtils = factory();
})(typeof self !== 'undefined' ? self : globalThis, function createConfigUtils() {
  const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

  /**
   * 判断文本是否已经带有 URL 协议。
   *
   * @param {string} value 用户输入的地址文本。
   * @returns {boolean} 如果地址已经包含协议则返回 true。
   */
  function hasProtocol(value) {
    return /^[a-zA-Z][a-zA-Z\d+\-.]*:\/\//.test(String(value || ''));
  }

  /**
   * 按指定默认协议归一化 base URL。
   *
   * 归一化会去掉 hash、query 和尾部斜杠，保留用户填写的路径前缀，
   * 这样自托管在子路径下的服务也可以正常拼接接口路径。
   *
   * @param {string} rawValue 用户输入的地址。
   * @param {string} defaultProtocol 用户没有填写协议时使用的默认协议。
   * @returns {string} 归一化后的 base URL；非法地址返回空字符串。
   */
  function normalizeBaseUrl(rawValue = '', defaultProtocol = 'https') {
    const value = String(rawValue || '').trim();
    if (!value) return '';
    const candidate = hasProtocol(value) ? value : `${defaultProtocol}://${value}`;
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
   * 归一化 chatgpt2api 地址。
   *
   * @param {string} rawValue 用户填写的 host。
   * @returns {string} 去掉尾斜杠后的 host；用户省略协议时默认补 http。
   */
  function normalizeHost(rawValue = '') {
    return normalizeBaseUrl(rawValue, 'http');
  }

  /**
   * 归一化 Cloudflare Temp Email 管理 API 地址。
   *
   * @param {string} rawValue 用户填写的 Temp API base URL。
   * @returns {string} 去掉尾斜杠后的 base URL；用户省略协议时默认补 https。
   */
  function normalizeTempApi(rawValue = '') {
    return normalizeBaseUrl(rawValue, 'https');
  }

  /**
   * 从邮箱池文本中解析邮箱列表。
   *
   * 支持一行一个邮箱，也兼容逗号、分号和空白分隔。邮箱会转为小写并去重，
   * 非法片段会被忽略，调用方可通过校验结果提示用户修正。
   *
   * @param {string|string[]} rawValue 邮箱池文本或数组。
   * @returns {string[]} 去重后的邮箱列表。
   */
  function parseEmailLines(rawValue = '') {
    const source = Array.isArray(rawValue) ? rawValue.join('\n') : String(rawValue || '');
    const tokens = source.split(/[\s,;，；]+/).map((item) => item.trim()).filter(Boolean);
    const seen = new Set();
    const emails = [];
    for (const token of tokens) {
      const email = token.toLowerCase();
      if (!EMAIL_PATTERN.test(email) || seen.has(email)) continue;
      seen.add(email);
      emails.push(email);
    }
    return emails;
  }

  /**
   * 合并用户最新填写的邮箱池和已有运行状态。
   *
   * @param {Array<{email:string,status:string,reason?:string,updatedAt?:number}>} existingPool 已保存的邮箱状态。
   * @param {string[]} emails 最新配置中的邮箱列表。
   * @returns {Array<{email:string,status:string,reason:string,updatedAt:number}>} 合并后的邮箱池。
   */
  function mergeEmailPool(existingPool = [], emails = []) {
    const existingByEmail = new Map();
    for (const item of Array.isArray(existingPool) ? existingPool : []) {
      const email = String(item?.email || '').trim().toLowerCase();
      if (!email) continue;
      existingByEmail.set(email, {
        email,
        status: item.status || 'pending',
        reason: item.reason || '',
        updatedAt: Number(item.updatedAt || 0) || Date.now(),
      });
    }

    return emails.map((email) => {
      const existing = existingByEmail.get(email);
      if (existing) return existing;
      return {
        email,
        status: 'pending',
        reason: '',
        updatedAt: Date.now(),
      };
    });
  }

  /**
   * 统计邮箱池各状态数量。
   *
   * @param {Array<{status:string}>} pool 邮箱池。
   * @returns {{total:number,pending:number,running:number,used:number,failed:number}} 汇总结果。
   */
  function summarizeEmailPool(pool = []) {
    const summary = { total: 0, pending: 0, running: 0, used: 0, failed: 0 };
    for (const item of Array.isArray(pool) ? pool : []) {
      summary.total += 1;
      const status = item?.status;
      if (Object.prototype.hasOwnProperty.call(summary, status)) {
        summary[status] += 1;
      }
    }
    return summary;
  }

  /**
   * 归一化并校验完整配置。
   *
   * @param {object} rawConfig 用户界面保存的原始配置。
   * @returns {{ok:boolean,errors:string[],settings:object,emails:string[]}} 校验结果。
   */
  function validateConfig(rawConfig = {}) {
    const settings = {
      host: normalizeHost(rawConfig.host),
      key: String(rawConfig.key || '').trim(),
      emails: Array.isArray(rawConfig.emails)
        ? rawConfig.emails.join('\n')
        : String(rawConfig.emails || ''),
      tempApi: normalizeTempApi(rawConfig.tempApi),
      tempAuth: String(rawConfig.tempAuth || '').trim(),
      tempCustomAuth: String(rawConfig.tempCustomAuth || '').trim(),
      password: String(rawConfig.password || ''),
    };
    const emails = parseEmailLines(settings.emails);
    const errors = [];

    if (!settings.host) errors.push('chatgpt2api 地址不能为空或格式不正确');
    if (!settings.key) errors.push('管理员 Key 不能为空');
    if (!emails.length) errors.push('邮箱池至少需要一个合法邮箱');
    if (!settings.tempApi) errors.push('Temp API 地址不能为空或格式不正确');
    if (!settings.tempAuth) errors.push('Temp Auth 不能为空');
    if (!settings.password) errors.push('账户密码不能为空');

    return {
      ok: errors.length === 0,
      errors,
      settings,
      emails,
    };
  }

  return {
    EMAIL_PATTERN,
    normalizeBaseUrl,
    normalizeHost,
    normalizeTempApi,
    parseEmailLines,
    mergeEmailPool,
    summarizeEmailPool,
    validateConfig,
  };
});
