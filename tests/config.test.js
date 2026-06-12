const test = require('node:test');
const assert = require('node:assert/strict');
const ConfigUtils = require('../lib/config');

test('normalizeHost 会补全协议并去掉尾斜杠', () => {
  assert.equal(ConfigUtils.normalizeHost('localhost:8000///'), 'http://localhost:8000');
  assert.equal(ConfigUtils.normalizeHost('https://demo.example.com/api/?x=1#top'), 'https://demo.example.com/api');
});

test('normalizeTempApi 会默认使用 https 并保留子路径', () => {
  assert.equal(ConfigUtils.normalizeTempApi('mail.example.com/admin/'), 'https://mail.example.com/admin');
});

test('parseEmailLines 会去重、转小写并忽略非法片段', () => {
  assert.deepEqual(
    ConfigUtils.parseEmailLines('A@Example.com\nbad\nb@example.com, a@example.com; C@example.com'),
    ['a@example.com', 'b@example.com', 'c@example.com']
  );
});

test('mergeEmailPool 会保留已有邮箱状态并添加新邮箱', () => {
  const pool = ConfigUtils.mergeEmailPool(
    [{ email: 'a@example.com', status: 'failed', reason: '验证码超时', updatedAt: 1 }],
    ['a@example.com', 'b@example.com']
  );
  assert.equal(pool[0].status, 'failed');
  assert.equal(pool[0].reason, '验证码超时');
  assert.equal(pool[1].status, 'pending');
});

test('validateConfig 会返回归一化配置和缺失项错误', () => {
  const invalid = ConfigUtils.validateConfig({});
  assert.equal(invalid.ok, false);
  assert.match(invalid.errors.join('\n'), /chatgpt2api/);
  assert.match(invalid.errors.join('\n'), /管理员 Key/);

  const valid = ConfigUtils.validateConfig({
    host: '127.0.0.1:8000/',
    key: 'k',
    emails: 'u@example.com',
    tempApi: 'mail.example.com/',
    tempAuth: 'auth',
    tempCustomAuth: 'site',
    password: 'pwd',
  });
  assert.equal(valid.ok, true);
  assert.equal(valid.settings.host, 'http://127.0.0.1:8000');
  assert.equal(valid.settings.tempCustomAuth, 'site');
  assert.deepEqual(valid.emails, ['u@example.com']);
});
