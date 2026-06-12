const test = require('node:test');
const assert = require('node:assert/strict');
const OAuthApi = require('../lib/oauth-api');

test('requestOAuthStart 会请求正确路径和 Authorization header', async () => {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, options });
    return new Response(JSON.stringify({ session_id: 'sid', authorize_url: 'https://auth.example.com' }), { status: 200 });
  };

  const result = await OAuthApi.requestOAuthStart({
    host: 'http://localhost:8000/',
    key: 'admin-key',
    email: 'u@example.com',
    fetchImpl,
  });

  assert.equal(result.session_id, 'sid');
  assert.equal(calls[0].url, 'http://localhost:8000/api/accounts/oauth/start');
  assert.equal(calls[0].options.headers.Authorization, 'Bearer admin-key');
  assert.deepEqual(JSON.parse(calls[0].options.body), { email_hint: 'u@example.com' });
});

test('requestOAuthFinish 会提交 session_id 和 callback', async () => {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, options });
    return new Response(JSON.stringify({ added: 1 }), { status: 200 });
  };

  const result = await OAuthApi.requestOAuthFinish({
    host: 'http://localhost:8000',
    key: 'admin-key',
    sessionId: 'sid',
    callback: 'https://platform.openai.com/auth/callback?code=abc',
    fetchImpl,
  });

  assert.equal(result.added, 1);
  assert.equal(calls[0].url, 'http://localhost:8000/api/accounts/oauth/finish');
  assert.deepEqual(JSON.parse(calls[0].options.body), {
    session_id: 'sid',
    callback: 'https://platform.openai.com/auth/callback?code=abc',
  });
});

test('错误响应会提取 detail.error', async () => {
  const fetchImpl = async () => new Response(JSON.stringify({ detail: { error: 'bad oauth' } }), { status: 400 });
  await assert.rejects(
    () => OAuthApi.requestOAuthStart({ host: 'http://x', key: 'k', email: 'u@example.com', fetchImpl }),
    /bad oauth/
  );
});
