const test = require('node:test');
const assert = require('node:assert/strict');
const CookieUtils = require('../lib/cookies');

test('shouldClearOpenAiCookie 只匹配 OpenAI/ChatGPT 相关域名', () => {
  assert.equal(CookieUtils.shouldClearOpenAiCookie({ domain: '.openai.com' }), true);
  assert.equal(CookieUtils.shouldClearOpenAiCookie({ domain: '.auth.openai.com' }), true);
  assert.equal(CookieUtils.shouldClearOpenAiCookie({ domain: '.example.com' }), false);
});

test('clearOpenAiCookies 会按目标域查询并在删除时保留 storeId 与 partitionKey', async () => {
  const getAllCalls = [];
  const removeCalls = [];
  const partitionKey = { topLevelSite: 'https://openai.com' };
  const chromeApi = {
    cookies: {
      async getAllCookieStores() {
        return [{ id: '0' }];
      },
      async getAll(query) {
        getAllCalls.push(query);
        if (query.domain === 'openai.com') {
          return [
            { name: 'session', domain: '.openai.com', path: '/', storeId: '0', partitionKey },
            { name: 'other', domain: '.example.com', path: '/', storeId: '0' },
          ];
        }
        if (query.domain === 'auth.openai.com') {
          return [
            { name: 'auth', domain: '.auth.openai.com', path: '/u', storeId: '0' },
          ];
        }
        return [];
      },
      async remove(details) {
        removeCalls.push(details);
        return details;
      },
    },
  };

  const result = await CookieUtils.clearOpenAiCookies(chromeApi);
  assert.equal(result.found, 2);
  assert.equal(result.removed, 2);
  assert.ok(getAllCalls.some((call) => call.domain === 'openai.com' && call.storeId === '0'));
  assert.deepEqual(removeCalls[0].partitionKey, partitionKey);
  assert.equal(removeCalls[0].storeId, '0');
  assert.equal(removeCalls[0].name, 'session');
  assert.match(removeCalls[0].url, /^https:\/\/openai\.com\//);
});
