const test = require('node:test');
const assert = require('node:assert/strict');
const CallbackUtils = require('../lib/callback');

test('isPlatformOAuthCallbackUrl 只接受 platform callback 且必须包含 code', () => {
  assert.equal(CallbackUtils.isPlatformOAuthCallbackUrl('https://platform.openai.com/auth/callback?code=abc&state=s'), true);
  assert.equal(CallbackUtils.isPlatformOAuthCallbackUrl('https://platform.openai.com/auth/callback?state=s'), false);
  assert.equal(CallbackUtils.isPlatformOAuthCallbackUrl('https://platform.openai.com/other?code=abc'), false);
  assert.equal(CallbackUtils.isPlatformOAuthCallbackUrl('http://platform.openai.com/auth/callback?code=abc'), false);
});

test('getOAuthStateFromUrl 会从 authorize URL 和 callback URL 中提取 state', () => {
  assert.equal(
    CallbackUtils.getOAuthStateFromUrl('https://auth.openai.com/api/accounts/authorize?client_id=x&state=sid.nonce'),
    'sid.nonce'
  );
  assert.equal(
    CallbackUtils.getOAuthStateFromUrl('https://platform.openai.com/auth/callback?code=abc&state=sid.nonce'),
    'sid.nonce'
  );
  assert.equal(CallbackUtils.getOAuthStateFromUrl('not a url'), '');
});

test('isExpectedOAuthCallbackUrl 会拒绝旧 OAuth state 的 callback', () => {
  const current = 'https://platform.openai.com/auth/callback?code=current-code&state=current-state';
  const stale = 'https://platform.openai.com/auth/callback?code=old-code&state=old-state';
  assert.equal(CallbackUtils.isExpectedOAuthCallbackUrl(current, 'current-state'), true);
  assert.equal(CallbackUtils.isExpectedOAuthCallbackUrl(stale, 'current-state'), false);
  assert.equal(CallbackUtils.isExpectedOAuthCallbackUrl(current, ''), true);
});

test('getCallbackUrlFromNavigation 只接受当前 tab 和主 frame', () => {
  const url = 'https://platform.openai.com/auth/callback?code=abc';
  assert.equal(CallbackUtils.getCallbackUrlFromNavigation({ tabId: 7, frameId: 0, url }, 7), url);
  assert.equal(CallbackUtils.getCallbackUrlFromNavigation({ tabId: 8, frameId: 0, url }, 7), '');
  assert.equal(CallbackUtils.getCallbackUrlFromNavigation({ tabId: 7, frameId: 2, url }, 7), '');
});

test('getCallbackUrlFromNavigation 会按期望 state 过滤 callback', () => {
  const current = 'https://platform.openai.com/auth/callback?code=abc&state=current-state';
  const stale = 'https://platform.openai.com/auth/callback?code=abc&state=old-state';
  assert.equal(CallbackUtils.getCallbackUrlFromNavigation({ tabId: 7, frameId: 0, url: current }, 7, 'current-state'), current);
  assert.equal(CallbackUtils.getCallbackUrlFromNavigation({ tabId: 7, frameId: 0, url: stale }, 7, 'current-state'), '');
});

test('getCallbackUrlFromTabUpdate 会忽略其它 tab 和无 code URL', () => {
  const url = 'https://platform.openai.com/auth/callback?code=abc';
  assert.equal(CallbackUtils.getCallbackUrlFromTabUpdate(7, { url }, {}, 7), url);
  assert.equal(CallbackUtils.getCallbackUrlFromTabUpdate(8, { url }, {}, 7), '');
  assert.equal(CallbackUtils.getCallbackUrlFromTabUpdate(7, { url: 'https://platform.openai.com/auth/callback' }, {}, 7), '');
});

test('getCallbackUrlFromTabUpdate 会按期望 state 过滤 callback', () => {
  const current = 'https://platform.openai.com/auth/callback?code=abc&state=current-state';
  const stale = 'https://platform.openai.com/auth/callback?code=abc&state=old-state';
  assert.equal(CallbackUtils.getCallbackUrlFromTabUpdate(7, { url: current }, {}, 7, 'current-state'), current);
  assert.equal(CallbackUtils.getCallbackUrlFromTabUpdate(7, { url: stale }, {}, 7, 'current-state'), '');
});
