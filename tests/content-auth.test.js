const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

/**
 * 构造最小 DOM 环境并加载认证页内容脚本。
 *
 * @param {object} options 页面模拟选项。
 * @returns {{sendMessage:Function,state:object}} 消息发送器和页面状态。
 */
function loadOpenAiAuthContentScript(options = {}) {
  const source = fs.readFileSync('content/openai-auth.js', 'utf8');
  const state = {
    clicks: 0,
    events: [],
    retryVisible: options.retryVisible !== false,
    retryDisabled: Boolean(options.retryDisabled),
  };
  const retryButton = {
    disabled: state.retryDisabled,
    textContent: options.retryText || '重试',
    getAttribute(name) {
      if (name === 'data-dd-action-name') return 'Try again';
      if (name === 'aria-label') return this.textContent;
      if (name === 'value') return this.textContent;
      if (name === 'title') return this.textContent;
      return '';
    },
    getBoundingClientRect() {
      return { width: 160, height: 44 };
    },
    dispatchEvent(event) {
      state.events.push(event.type);
      return true;
    },
    click() {
      state.clicks += 1;
    },
  };
  let listener = null;
  const context = {
    console,
    setTimeout,
    clearTimeout,
    URL,
    Event: class Event {
      constructor(type) {
        this.type = type;
      }
    },
    MouseEvent: class MouseEvent {
      constructor(type) {
        this.type = type;
      }
    },
    KeyboardEvent: class KeyboardEvent {
      constructor(type, init = {}) {
        this.type = type;
        this.key = init.key || '';
      }
    },
    chrome: {
      runtime: {
        onMessage: {
          addListener(callback) {
            listener = callback;
          },
        },
      },
    },
    document: {
      title: options.title || '',
      body: {
        innerText: options.bodyText || '',
      },
      querySelector(selector) {
        if (selector === 'button[data-dd-action-name="Try again"]' && state.retryVisible) {
          return retryButton;
        }
        return null;
      },
      querySelectorAll(selector) {
        if (selector.includes('button') && state.retryVisible) {
          return [retryButton];
        }
        return [];
      },
    },
    getComputedStyle() {
      return { visibility: 'visible', display: 'block' };
    },
  };
  context.location = {
    href: options.url || 'https://auth.openai.com/log-in/password',
  };
  context.window = context;
  vm.runInNewContext(source, context, { filename: 'content/openai-auth.js' });

  return {
    state,
    sendMessage(message) {
      return new Promise((resolve) => {
        listener(message, {}, resolve);
      });
    },
  };
}

test('openai auth content script 会识别密码页 Route Error 重试页', async () => {
  const page = loadOpenAiAuthContentScript({
    bodyText: '糟糕，出错了！ Route Error (400 Invalid content type: text/html; charset=UTF-8): Invalid content type: text/html; charset=UTF-8',
    retryText: '重试',
  });

  const result = await page.sendMessage({ type: 'GET_AUTH_STATE' });

  assert.equal(result.ok, true);
  assert.equal(result.state, 'retry_error_page');
  assert.equal(result.retryEnabled, true);
  assert.match(result.reason, /Route Error|内容类型错误/);
});

test('openai auth content script 可以点击认证错误页重试按钮', async () => {
  const page = loadOpenAiAuthContentScript({
    bodyText: 'Oops, an error occurred! Route Error (400 Invalid content type: text/html; charset=UTF-8)',
    retryText: 'Try again',
  });

  const result = await page.sendMessage({ type: 'CLICK_AUTH_RETRY' });

  assert.equal(result.ok, true);
  assert.equal(page.state.clicks, 1);
  assert.deepEqual(page.state.events, ['mousedown', 'mouseup']);
});
