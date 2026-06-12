const test = require('node:test');
const assert = require('node:assert/strict');
const zlib = require('node:zlib');
const TempEmail = require('../lib/temp-email');

test('getMailRows 支持嵌套响应结构', () => {
  assert.deepEqual(TempEmail.getMailRows({ data: { items: [{ id: 1 }] } }), [{ id: 1 }]);
  assert.deepEqual(TempEmail.getMailRows({ result: { messages: [{ id: 2 }] } }), [{ id: 2 }]);
});

test('buildHeaders 会区分管理员密码和站点访问密码', () => {
  assert.deepEqual(
    TempEmail.buildHeaders({ tempAuth: 'admin-secret', tempCustomAuth: 'site-secret' }, true),
    {
      Accept: 'application/json',
      'x-admin-auth': 'admin-secret',
      'x-custom-auth': 'site-secret',
      'Content-Type': 'application/json',
    }
  );
  assert.deepEqual(
    TempEmail.buildUserHeaders({ tempAuth: 'admin-secret', tempCustomAuth: 'site-secret' }, 'jwt-1'),
    {
      Authorization: 'Bearer jwt-1',
      Accept: 'application/json',
      'x-custom-auth': 'site-secret',
    }
  );
  assert.equal(
    TempEmail.buildUserHeaders({ tempAuth: 'legacy-secret' }, 'jwt-2')['x-custom-auth'],
    'legacy-secret'
  );
});

test('extractVerificationCode 支持英文和中文上下文', () => {
  assert.equal(TempEmail.extractVerificationCode('Your verification code is 123456.'), '123456');
  assert.equal(TempEmail.extractVerificationCode('验证码：654321，请勿泄露'), '654321');
});

test('extractRawMimeText 支持 base64 MIME 正文', () => {
  const raw = [
    'Subject: OpenAI verification',
    'From: OpenAI <noreply@openai.com>',
    'To: user@example.com',
    'Content-Type: text/plain; charset=utf-8',
    'Content-Transfer-Encoding: base64',
    '',
    Buffer.from('Your code is 135790', 'utf8').toString('base64'),
  ].join('\r\n');
  const text = TempEmail.extractRawMimeText(raw);
  assert.match(text, /135790/);
});

test('extractRawMimeText 支持 quoted-printable HTML 正文', () => {
  const raw = [
    'Subject: OpenAI verification',
    'From: OpenAI <noreply@openai.com>',
    'To: user@example.com',
    'Content-Type: text/html; charset=utf-8',
    'Content-Transfer-Encoding: quoted-printable',
    '',
    '<p>Your verification code is <strong>246802</strong></p>',
  ].join('\n');
  const text = TempEmail.extractRawMimeText(raw);
  assert.match(text, /246802/);
});

test('pickVerificationMessage 只接受当前邮箱、本轮之后、OpenAI 相关邮件', () => {
  const afterTimestamp = Date.parse('2026-06-12T00:00:00Z');
  const result = TempEmail.pickVerificationMessage([
    {
      id: 'old',
      to: 'user@example.com',
      from: 'OpenAI <noreply@openai.com>',
      subject: 'OpenAI code',
      body: 'Your code is 111111',
      receivedAt: '2026-06-11T23:59:59Z',
    },
    {
      id: 'other',
      to: 'other@example.com',
      from: 'OpenAI <noreply@openai.com>',
      subject: 'OpenAI code',
      body: 'Your code is 222222',
      receivedAt: '2026-06-12T00:01:00Z',
    },
    {
      id: 'ok',
      to: 'user@example.com',
      from: 'OpenAI <noreply@openai.com>',
      subject: 'OpenAI code',
      body: '<p>Your verification code is 333333</p>',
      receivedAt: '2026-06-12T00:02:00Z',
    },
  ], {
    targetEmail: 'user@example.com',
    afterTimestamp,
  });
  assert.equal(result.code, '333333');
  assert.equal(result.message.id, 'ok');
});

test('normalizeMessage 支持 FlowPilot 风格的 Cloudflare Temp Email 字段', () => {
  const message = TempEmail.normalizeMessage({
    _id: 'mail-flowpilot-1',
    mail_address: 'FoxWG22QS5M8K@dota8.online',
    original_recipient: 'FoxWG22QS5M8K@dota8.online',
    mail_from: { emailAddress: { address: 'noreply@tm.openai.com' } },
    title: 'Login code',
    body_html: '<html><body><p>Your login code is <strong>918273</strong></p></body></html>',
    createdAt: '2026-06-12T05:30:00.000Z',
  });

  assert.equal(message.id, 'mail-flowpilot-1');
  assert.equal(message.address, 'foxwg22qs5m8k@dota8.online');
  assert.equal(message.originalRecipient, 'foxwg22qs5m8k@dota8.online');
  assert.equal(message.from, 'noreply@tm.openai.com');
  assert.match(message.bodyPreview, /918273/);

  const result = TempEmail.pickVerificationMessage([message], {
    targetEmail: 'foxwg22qs5m8k@dota8.online',
    afterTimestamp: Date.parse('2026-06-12T05:00:00.000Z'),
  });
  assert.equal(result.code, '918273');
});

test('pickVerificationMessage 会解析 cloudflare_temp_email raw_mails 的 source + raw 字段', () => {
  const raw = [
    'From: OpenAI <noreply@tm.openai.com>',
    'To: foxwg22qs5m8k@dota8.online',
    'Subject: Login code',
    'Date: Fri, 12 Jun 2026 07:20:00 GMT',
    'Content-Type: text/plain; charset=utf-8',
    '',
    'Your login code is 889900',
  ].join('\r\n');

  const result = TempEmail.pickVerificationMessage([
    {
      id: 'raw-mail-row',
      address: 'foxwg22qs5m8k@dota8.online',
      source: 'noreply@tm.openai.com',
      raw,
      created_at: '2026-06-12T07:20:00.000Z',
    },
  ], {
    targetEmail: 'foxwg22qs5m8k@dota8.online',
    afterTimestamp: Date.parse('2026-06-12T07:00:00.000Z'),
  });

  assert.equal(result.code, '889900');
  assert.equal(result.message.subject, 'Login code');
  assert.equal(result.message.from, 'noreply@tm.openai.com');
});

test('normalizeMessage 会从 raw MIME Date 头解析邮件时间', () => {
  const message = TempEmail.normalizeMessage({
    address: 'foxwg22qs5m8k@dota8.online',
    raw: [
      'From: OpenAI <noreply@tm.openai.com>',
      'To: foxwg22qs5m8k@dota8.online',
      'Subject: Login code',
      'Date: Fri, 12 Jun 2026 07:37:41 GMT',
      'Content-Type: text/plain; charset=utf-8',
      '',
      'Your login code is 123123',
    ].join('\r\n'),
  });

  assert.equal(message.receivedTimestamp, Date.parse('Fri, 12 Jun 2026 07:37:41 GMT'));
});

test('normalizeMessage 优先使用 raw MIME Date 避免数据库时间时区错位', () => {
  const raw = [
    'From: OpenAI <noreply@tm.openai.com>',
    'To: foxwg22qs5m8k@dota8.online',
    'Subject: Your temporary OpenAI login code',
    'Date: Fri, 12 Jun 2026 08:02:29 GMT',
    'Content-Type: text/plain; charset=utf-8',
    '',
    'Your temporary OpenAI login code is 485983',
  ].join('\r\n');
  const row = {
    id: 'mail-with-shifted-db-time',
    address: 'foxwg22qs5m8k@dota8.online',
    source: 'noreply@tm.openai.com',
    raw,
    created_at: '2026-06-12T00:02:29.000Z',
  };
  const message = TempEmail.normalizeMessage(row);
  const result = TempEmail.pickVerificationMessage([row], {
    targetEmail: 'foxwg22qs5m8k@dota8.online',
    afterTimestamp: Date.parse('2026-06-12T08:02:28.000Z'),
    requireFreshTimestamp: true,
  });

  assert.equal(message.receivedTimestamp, Date.parse('Fri, 12 Jun 2026 08:02:29 GMT'));
  assert.equal(result.code, '485983');
  assert.equal(result.message.id, 'mail-with-shifted-db-time');
});

test('pickVerificationMessageWithFallback 可在服务端时间异常时回退命中验证码', () => {
  const result = TempEmail.pickVerificationMessageWithFallback([
    {
      id: 'mail-old-time',
      address: 'user@example.com',
      from: 'noreply@tm.openai.com',
      subject: 'Login code',
      body: 'Your login code is 445566',
      receivedAt: '2026-06-12T00:00:00.000Z',
    },
  ], {
    targetEmail: 'user@example.com',
    afterTimestamp: Date.parse('2026-06-12T01:00:00.000Z'),
  });

  assert.equal(result.match.code, '445566');
  assert.equal(result.usedTimeFallback, true);
});

test('pollTempEmailCode 会轮询列表并返回验证码', async () => {
  let calls = 0;
  const fetchImpl = async () => {
    calls += 1;
    if (calls === 1) {
      return new Response(JSON.stringify({ data: [] }), { status: 200 });
    }
    return new Response(JSON.stringify({
      data: [
        {
          id: 'm1',
          to: 'user@example.com',
          from: 'OpenAI <noreply@openai.com>',
          subject: 'Verify your email',
          body: 'Your verification code is 777888',
          receivedAt: new Date().toISOString(),
        },
      ],
    }), { status: 200 });
  };

  const result = await TempEmail.pollTempEmailCode({
    tempApi: 'https://mail.example.com',
    tempAuth: 'auth',
  }, {
    email: 'user@example.com',
    afterTimestamp: Date.now() - 1000,
    maxAttempts: 2,
    intervalMs: 0,
    fetchImpl,
  });

  assert.equal(result.code, '777888');
  assert.equal(result.attempt, 2);
});

test('pollTempEmailCode 前几轮不会用早于本轮开始时间的旧验证码', async () => {
  let adminMailCalls = 0;
  const makeRaw = (date, code) => [
    'From: OpenAI <noreply@tm.openai.com>',
    'To: foxwg22qs5m8k@dota8.online',
    'Subject: Login code',
    `Date: ${date}`,
    'Content-Type: text/plain; charset=utf-8',
    '',
    `Your login code is ${code}`,
  ].join('\r\n');
  const oldMail = {
    id: 'old-mail',
    address: 'foxwg22qs5m8k@dota8.online',
    source: 'noreply@tm.openai.com',
    raw: makeRaw('Fri, 12 Jun 2026 07:23:20 GMT', '617413'),
  };
  const newMail = {
    id: 'new-mail',
    address: 'foxwg22qs5m8k@dota8.online',
    source: 'noreply@tm.openai.com',
    raw: makeRaw('Fri, 12 Jun 2026 07:37:41 GMT', '990011'),
  };
  const fetchImpl = async (url) => {
    const currentUrl = String(url);
    if (currentUrl.includes('/admin/mails')) {
      adminMailCalls += 1;
      return new Response(JSON.stringify({
        results: adminMailCalls === 1 ? [oldMail] : [newMail, oldMail],
      }), { status: 200 });
    }
    if (currentUrl.includes('/admin/get_address')) {
      return new Response('not found', { status: 404 });
    }
    if (currentUrl.includes('/admin/address')) {
      return new Response(JSON.stringify({ results: [] }), { status: 200 });
    }
    throw new Error(`未预期的请求：${currentUrl}`);
  };

  const result = await TempEmail.pollTempEmailCode({
    tempApi: 'https://mail.example.com',
    tempAuth: 'auth',
  }, {
    email: 'foxwg22qs5m8k@dota8.online',
    afterTimestamp: Date.parse('2026-06-12T07:37:40.000Z'),
    maxAttempts: 2,
    intervalMs: 0,
    fetchImpl,
  });

  assert.equal(result.code, '990011');
  assert.equal(result.message.id, 'new-mail');
  assert.equal(result.attempt, 2);
});

test('pollTempEmailCode 即使启用时间回退也不会使用明确过旧的验证码', async () => {
  const oldRaw = [
    'From: OpenAI <noreply@tm.openai.com>',
    'To: foxwg22qs5m8k@dota8.online',
    'Subject: Login code',
    'Date: Fri, 12 Jun 2026 07:23:20 GMT',
    'Content-Type: text/plain; charset=utf-8',
    '',
    'Your login code is 617413',
  ].join('\r\n');
  const fetchImpl = async (url) => {
    const currentUrl = String(url);
    if (currentUrl.includes('/admin/mails')) {
      return new Response(JSON.stringify({
        results: [{
          id: 'old-mail',
          address: 'foxwg22qs5m8k@dota8.online',
          source: 'noreply@tm.openai.com',
          raw: oldRaw,
        }],
      }), { status: 200 });
    }
    if (currentUrl.includes('/admin/get_address')) {
      return new Response('not found', { status: 404 });
    }
    if (currentUrl.includes('/admin/address')) {
      return new Response(JSON.stringify({ results: [] }), { status: 200 });
    }
    throw new Error(`未预期的请求：${currentUrl}`);
  };

  await assert.rejects(
    () => TempEmail.pollTempEmailCode({
      tempApi: 'https://mail.example.com',
      tempAuth: 'auth',
    }, {
      email: 'foxwg22qs5m8k@dota8.online',
      afterTimestamp: Date.parse('2026-06-12T07:37:40.000Z'),
      maxAttempts: 1,
      intervalMs: 0,
      timeFallbackAfterAttempts: 1,
      fetchImpl,
    }),
    /没有收到/
  );
});

test('pollTempEmailCode 不会因为 admin 详情接口 404 直接失败', async () => {
  const urls = [];
  const fetchImpl = async (url, options = {}) => {
    urls.push(String(url));
    if (String(url).includes('/admin/get_address')) {
      return new Response('not found', { status: 404 });
    }
    if (String(url).includes('/admin/address')) {
      return new Response(JSON.stringify({ results: [] }), { status: 200 });
    }
    return new Response(JSON.stringify({
      results: [
        {
          id: 'm1',
          address: 'user@example.com',
          raw: '',
          created_at: '2026-06-12T00:00:00.000Z',
        },
      ],
    }), { status: 200 });
  };

  await assert.rejects(
    () => TempEmail.pollTempEmailCode({
      tempApi: 'https://mail.example.com',
      tempAuth: 'auth',
    }, {
      email: 'user@example.com',
      afterTimestamp: Date.parse('2026-06-12T01:00:00.000Z'),
      maxAttempts: 1,
      intervalMs: 0,
      fetchImpl,
    }),
    /没有收到|OpenAI/
  );

  assert.equal(urls.some((url) => url.includes('/admin/mails/m1')), false);
});

test('pollTempEmailCode 会通过 admin 地址 JWT 兜底读取 parsed_mails', async () => {
  const urls = [];
  const fetchImpl = async (url, options = {}) => {
    urls.push(String(url));
    if (String(url).includes('/admin/get_address')) {
      return new Response('not found', { status: 404 });
    }
    if (String(url).includes('/admin/address')) {
      return new Response(JSON.stringify({
        results: [{ id: 7, name: 'user@example.com' }],
      }), { status: 200 });
    }
    if (String(url).includes('/admin/show_password/7')) {
      return new Response(JSON.stringify({ jwt: 'jwt-7' }), { status: 200 });
    }
    if (String(url).includes('/api/parsed_mails')) {
      assert.equal(options.headers.Authorization, 'Bearer jwt-7');
      return new Response(JSON.stringify({
        results: [
          {
            id: 'm1',
            sender: 'OpenAI <noreply@tm.openai.com>',
            subject: 'Login code',
            text: 'Your login code is 112244',
            created_at: '2026-06-12T00:00:00.000Z',
          },
        ],
      }), { status: 200 });
    }
    return new Response(JSON.stringify({
      results: [
        {
          id: 'm1',
          address: 'user@example.com',
          raw: '',
          created_at: '2026-06-12T00:00:00.000Z',
        },
      ],
    }), { status: 200 });
  };

  const result = await TempEmail.pollTempEmailCode({
    tempApi: 'https://mail.example.com',
    tempAuth: 'auth',
  }, {
    email: 'user@example.com',
    afterTimestamp: Date.parse('2026-06-12T01:00:00.000Z'),
    maxAttempts: 1,
    intervalMs: 0,
    timeFallbackAfterAttempts: 1,
    timeFallbackGraceMs: 2 * 60 * 60 * 1000,
    fetchImpl,
  });

  assert.equal(result.code, '112244');
  assert.equal(result.usedTimeFallback, true);
  assert.ok(urls.some((url) => url.includes('/api/parsed_mails')));
  assert.equal(urls.some((url) => url.includes('/admin/mails/m1')), false);
});

test('pollTempEmailCode 读取用户侧 parsed_mails 时会携带站点访问密码', async () => {
  const urls = [];
  const fetchImpl = async (url, options = {}) => {
    const currentUrl = String(url);
    urls.push(currentUrl);
    if (currentUrl.includes('/admin/mails')) {
      assert.equal(options.headers['x-admin-auth'], 'admin-secret');
      assert.equal(options.headers['x-custom-auth'], 'site-secret');
      return new Response(JSON.stringify({ results: [] }), { status: 200 });
    }
    if (currentUrl.includes('/admin/get_address')) {
      assert.equal(options.headers['x-admin-auth'], 'admin-secret');
      assert.equal(options.headers['x-custom-auth'], 'site-secret');
      return new Response(JSON.stringify({
        address: 'user@example.com',
        jwt: 'address-jwt',
      }), { status: 200 });
    }
    if (currentUrl.includes('/api/parsed_mails')) {
      assert.equal(options.headers.Authorization, 'Bearer address-jwt');
      assert.equal(options.headers['x-custom-auth'], 'site-secret');
      return new Response(JSON.stringify({
        results: [
          {
            id: 'm-private-site',
            sender: 'OpenAI <noreply@tm.openai.com>',
            subject: 'Login code',
            text: 'Your login code is 778899',
            created_at: '2026-06-12T01:02:00.000Z',
          },
        ],
      }), { status: 200 });
    }
    throw new Error(`未预期的请求：${currentUrl}`);
  };

  const result = await TempEmail.pollTempEmailCode({
    tempApi: 'https://mail.example.com',
    tempAuth: 'admin-secret',
    tempCustomAuth: 'site-secret',
  }, {
    email: 'user@example.com',
    afterTimestamp: Date.parse('2026-06-12T01:00:00.000Z'),
    maxAttempts: 1,
    intervalMs: 0,
    fetchImpl,
  });

  assert.equal(result.code, '778899');
  assert.ok(urls.some((url) => url.includes('/api/parsed_mails')));
});

test('fetchMailList 会解压 raw_blob 并从 raw MIME 中提取验证码', async () => {
  const raw = [
    'From: OpenAI <noreply@tm.openai.com>',
    'To: user@example.com',
    'Subject: Login code',
    'Content-Type: text/plain; charset=utf-8',
    '',
    'Your login code is 556677',
  ].join('\r\n');
  const compressed = Array.from(zlib.gzipSync(Buffer.from(raw, 'utf8')));
  const fetchImpl = async () => new Response(JSON.stringify({
    results: [
      {
        id: 'blob-mail',
        address: 'user@example.com',
        raw_blob: compressed,
        created_at: new Date().toISOString(),
      },
    ],
  }), { status: 200 });

  const rows = await TempEmail.fetchMailList({
    tempApi: 'https://mail.example.com',
    tempAuth: 'auth',
  }, {
    email: 'user@example.com',
    fetchImpl,
  });
  const picked = TempEmail.pickVerificationMessage(rows, {
    targetEmail: 'user@example.com',
    afterTimestamp: Date.now() - 1000,
  });

  assert.equal(rows[0].raw.includes('556677'), true);
  assert.equal(picked.code, '556677');
});
