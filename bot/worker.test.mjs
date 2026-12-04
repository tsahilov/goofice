import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, verify } from 'node:crypto';
import { createWorker, formatSummary, weekDates } from './worker.mjs';

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const clock = Date.parse('2026-12-31T21:05:00Z');
const cron = { cron: '0 17 * * *', scheduledTime: clock };
const webhook = 'https://worker.invalid/webhook';
const fakeToken = '123456:FAKE_TEST_TOKEN';
const secret = 'fake_test_webhook_secret';
const stamp = '2027-01-01T01:00:00.';
const chat = id => ({ type: 'private', id });
const command = (text, id = 100, type = 'private') => ({ message: { chat: { id, type }, text } });
const callback = (id = 'q1', from = 100) => ({ callback_query: {
  id, from: { id: from }, data: 'gooffice:refresh', message: { chat: chat(100), message_id: 42 },
} });
const profile = (id, name) => ({ mapValue: { fields: { id: { stringValue: id }, name: { stringValue: name } } } });

function fixture({ profiles = { a: 'Аня', b: 'Борис', c: 'Саша' }, telegram, firestore, kvPage = Infinity } = {}) {
  let current = clock;
  let nextUpdate = 1;
  const kv = new Map();
  const writes = new Map();
  const calls = { telegram: [], dates: [], oauth: 0, registry: 0, logs: [], diagnostics: [], pauses: [], list: 0 };
  const env = {
    FIREBASE_PROJECT_ID: 'gooffice-5f6c0', TELEGRAM_BOT_TOKEN: fakeToken, TELEGRAM_WEBHOOK_SECRET: secret,
    FIREBASE_SERVICE_ACCOUNT_JSON: JSON.stringify({
      client_email: 'test@example.invalid', private_key: privateKey.export({ format: 'pem', type: 'pkcs8' }),
      token_uri: 'https://never-contact.invalid',
    }),
    SUBSCRIBERS: {
      async get(key) { return Array.isArray(key) ? new Map(key.map(k => [k, kv.get(k) ?? null])) : kv.get(key) ?? null; },
      async put(key, value, options) {
        if (/^(delivery|update):/.test(key)) {
          assert.equal(options.expirationTtl, 259200);
          assert.ok(current - (writes.get(key) ?? 0) >= 1000, 'KV per-key write limit');
          writes.set(key, current);
        }
        kv.set(key, value);
      },
      async delete(key) { kv.delete(key); },
      async list({ prefix, limit, cursor }) {
        calls.list++;
        const all = [...kv.keys()].filter(k => k.startsWith(prefix)).sort();
        const offset = Number(cursor ?? 0);
        const keys = all.slice(offset, offset + Math.min(limit, kvPage)).map(name => ({ name }));
        const next = offset + keys.length;
        return { keys, list_complete: next >= all.length, cursor: String(next) };
      },
    },
  };
  const request = async (url, init) => {
    assert.equal(init.redirect, 'manual');
    const target = new URL(url);
    if (target.href === 'https://oauth2.googleapis.com/token') {
      calls.oauth++;
      const [header, claims, signature] = init.body.get('assertion').split('.');
      const decode = part => JSON.parse(Buffer.from(part, 'base64url'));
      assert.equal(init.body.get('grant_type'), 'urn:ietf:params:oauth:grant-type:jwt-bearer');
      assert.equal(decode(header).alg, 'RS256');
      const issued = Math.floor(current / 1000);
      assert.deepEqual(decode(claims), { iss: 'test@example.invalid', aud: target.href,
        scope: 'https://www.googleapis.com/auth/datastore', iat: issued, exp: issued + 3600 });
      assert.ok(verify('RSA-SHA256', Buffer.from(header + '.' + claims), publicKey, Buffer.from(signature, 'base64url')));
      return Response.json({ access_token: 'mock-google-token', expires_in: 3600 });
    }
    if (target.hostname === 'api.telegram.org') {
      const method = target.pathname.split('/').at(-1);
      const params = JSON.parse(init.body);
      calls.telegram.push({ method, params });
      return await telegram?.(method, params) ?? Response.json({ ok: true, result: { message_id: params.message_id ?? 42 } });
    }
    assert.equal(target.hostname, 'firestore.googleapis.com');
    assert.equal(init.headers.Authorization, 'Bearer mock-google-token');
    assert.match(target.pathname, /^\/v1\/projects\/gooffice-5f6c0\/databases\/\(default\)\/documents\//);
    if (target.pathname.endsWith('/team/registry')) {
      calls.registry++;
      assert.equal(init.method, 'GET');
      return await firestore?.('registry') ?? Response.json({ fields: {
        version: { integerValue: '1' },
        profiles: { mapValue: { fields: Object.fromEntries(Object.entries(profiles).map(([id, name]) => [id, profile(id, name)])) } },
      } });
    }
    assert.equal(init.method, 'POST');
    const date = /\/days\/(\d{4}-\d{2}-\d{2}):runQuery$/.exec(target.pathname)?.[1];
    assert.ok(date, 'only Firestore read endpoints are allowed');
    calls.dates.push(date);
    const prefix = target.pathname.slice(4).replace(':runQuery', '/marks/');
    const query = JSON.parse(init.body).structuredQuery;
    assert.deepEqual(query.from, [{ collectionId: 'marks' }]);
    assert.deepEqual(query.where.fieldFilter.value.arrayValue.values,
      Object.keys(profiles).map(id => ({ referenceValue: prefix + id })));
    assert.equal(query.limit, 20);
    const mark = (id, timestamp) => ({ document: { name: prefix + id, fields: {
      memberId: { stringValue: id }, createdAt: { timestampValue: timestamp },
    } } });
    return await firestore?.(date, mark) ?? Response.json([{ readTime: 'mock' }]);
  };
  const advance = ms => { current += ms; };
  const worker = createWorker({ request, now: () => current, log: (event, details) => {
    calls.logs.push(event);
    calls.diagnostics.push({ event, ...details });
  },
    pause: async ms => { calls.pauses.push(ms); advance(ms); } });
  const send = (update, { url = webhook, method = 'POST', key = secret } = {}) =>
    worker.fetch(new Request(url, { method, headers: { 'X-Telegram-Bot-Api-Secret-Token': key },
      ...(method === 'POST' ? { body: JSON.stringify({ update_id: nextUpdate++, ...update }) } : {}) }), env);
  return { worker, env, calls, send, kv, advance };
}

test('webhook restricts route, method and secret before touching services', async () => {
  const f = fixture();
  assert.equal((await f.send(command('/start'), { url: 'https://worker.invalid/' })).status, 404);
  assert.equal((await f.send(command('/start'), { method: 'GET' })).status, 405);
  assert.equal((await f.send(command('/start'), { key: 'incorrect' })).status, 403);
  const malformed = new Request(webhook, { method: 'POST', headers: { 'X-Telegram-Bot-Api-Secret-Token': secret }, body: '{' });
  assert.equal((await f.worker.fetch(malformed, f.env)).status, 400);
  assert.equal(f.kv.size, 0);
  assert.equal(f.calls.telegram.length, 0);
});

test('private start and stop are idempotent, unrecognized groups are ignored', async () => {
  const f = fixture();
  await f.send(command('/start', 100, 'group'));
  assert.equal(f.kv.size, 0);
  assert.equal(f.calls.telegram.length, 0);
  await f.send(command('/start@GoOffice_Updates_Bot'));
  await f.send(command('/start'));
  assert.equal(f.kv.get('subscriber:100'), '1');
  await f.send(command('/stop'));
  await f.send(command('/stop'));
  assert.equal(f.kv.has('subscriber:100'), false);
});

const communityChat = { id: -100123, type: 'supergroup', username: 'goofficewow' };
const groupCommand = (text, actor = 10) => ({ message: {
  chat: communityChat, from: { id: actor, is_bot: false }, text,
} });

test('only community administrators can manage the group subscription; private subscriptions survive', async () => {
  const f = fixture({ telegram: method => method === 'getChatAdministrators'
    ? Response.json({ ok: true, result: [{ status: 'administrator', user: { id: 10 } }] }) : undefined });
  f.kv.set('subscriber:100', '1');
  await f.send(groupCommand('/start@gooffice_updates_bot', 11));
  assert.equal(f.kv.has('subscriber:-100123'), false);
  await f.send(groupCommand('/start@gooffice_updates_bot'));
  assert.equal(f.kv.get('subscriber:-100123'), '1');
  await f.send(groupCommand('/stop@gooffice_updates_bot', 11));
  assert.equal(f.kv.get('subscriber:-100123'), '1');
  await f.send(groupCommand('/stop@gooffice_updates_bot'));
  assert.equal(f.kv.has('subscriber:-100123'), false);
  assert.equal(f.kv.get('subscriber:100'), '1');
});

test('community members can request and refresh a summary without subscribing', async () => {
  const f = fixture();
  await f.send(groupCommand('/summary@gooffice_updates_bot', 11));
  assert.equal(f.calls.telegram[0].params.chat_id, '-100123');
  await f.send({ callback_query: {
    id: 'group-refresh', from: { id: 11, is_bot: false }, data: 'gooffice:refresh',
    message: { chat: communityChat, message_id: 42 },
  } });
  assert.ok(f.calls.telegram.some(call => call.method === 'editMessageText' && call.params.chat_id === '-100123'));
  assert.equal(f.calls.telegram.some(call => call.method === 'getChatAdministrators'), false);
  assert.equal(f.kv.has('subscriber:-100123'), false);
});

test('daily delivery includes subscribed groups and private chats, with existing duplicate protection', async () => {
  const f = fixture();
  f.kv.set('subscriber:-100123', '1');
  f.kv.set('subscriber:100', '1');
  await f.worker.scheduled(cron, f.env);
  await f.worker.scheduled(cron, f.env);
  const sends = f.calls.telegram.filter(call => call.method === 'sendMessage');
  assert.deepEqual(sends.map(call => call.params.chat_id).sort(), ['-100123', '100']);
});

test('Moscow calendar crosses midnight and year; manual summary signs OAuth and preserves timestamp and ID order', async () => {
  assert.deepEqual(weekDates(new Date('2026-12-31T20:59:59Z')).slice(0, 2), ['2027-01-01', '2027-01-02']);
  assert.deepEqual(weekDates(new Date('2028-02-28T21:00:00Z')).slice(0, 2), ['2028-03-01', '2028-03-02']);
  const f = fixture({ firestore: (date, mark) => date === '2027-01-02' ? Response.json([
    mark('c', stamp + '000000002Z'), mark('b', stamp + '000000001Z'),
    mark('removed', stamp + '000000000Z'), mark('a', stamp + '000000001Z'),
  ]) : undefined });
  assert.equal((await f.send(command('/summary'))).status, 200);
  assert.equal(f.calls.oauth, 1);
  assert.deepEqual(f.calls.dates, weekDates(new Date(clock)));
  const [delivery] = f.calls.telegram;
  assert.equal(delivery.method, 'sendMessage');
  assert.match(delivery.params.text, /Аня, Борис, Саша/);
  assert.match(delivery.params.text, /^<b>Дизайнеры планируют походы в офис<\/b>\n\n/);
  assert.match(delivery.params.text, /<b>сб, завтра \(3\)<\/b>\nАня, Борис, Саша/);
  assert.match(delivery.params.text, /<b>вс, послезавтра \(-\)<\/b>\n\n<b>пн, 4 января \(-\)<\/b>/);
  assert.doesNotMatch(delivery.params.text, /removed/);
  assert.equal(delivery.params.parse_mode, 'HTML');
  assert.ok(delivery.params.text.endsWith('Новый крутой лендос про наше комьюнити — <a href="https://covtorking.ru/">https://covtorking.ru/</a>'));
  assert.equal(delivery.params.reply_markup.inline_keyboard[0][0].text, 'Обновить сводку');
  assert.equal(delivery.params.reply_markup.inline_keyboard[0][1].callback_data, 'att:open');
  assert.equal(f.kv.has('subscriber:100'), false);
});

test('empty summary and max-size roster stay within Telegram limit', async () => {
  const f = fixture({ profiles: {} });
  await f.send(command('/summary'));
  assert.equal(f.calls.telegram[0].params.text.match(/ \(-\)<\/b>/g)?.length, 7);
  assert.equal(f.calls.dates.length, 0);
  const names = Array.from({ length: 20 }, (_, i) => 'Я'.repeat(22) + String(i + 10));
  const dates = weekDates(new Date(clock));
  const text = formatSummary(dates.map(date => ({ date, names })));
  assert.ok(text.length <= 4096);
  assert.equal(text.match(/ \(20\)<\/b>/g)?.length, 7);
  assert.ok(formatSummary(dates.map(date => ({ date, names: names.map(n => n + '🌟'.repeat(30)) }))).length <= 4096);
  const full = fixture({ profiles: Object.fromEntries(names.map((name, i) => ['p' + i, name])),
    firestore: (date, mark) => mark && Response.json(names.map((_, i) => mark('p' + i, stamp + '123456Z'))) });
  await full.send(command('/summary'));
  assert.equal(full.calls.telegram[0].params.text.match(/ \(20\)<\/b>/g)?.length, 7);
});

test('all 0–20 counts, bold day headings, and escaped name text', () => {
  const dates = weekDates(new Date(clock));
  for (let count = 0; count <= 20; count++) {
    const names = Array.from({ length: count }, () => 'Анна & <b>_Имя_</b>');
    const text = formatSummary(dates.map((date, i) => ({ date, names: i === 0 ? names : [] })));
    const first = text.split('\n\n')[1];
    assert.equal(first.split('\n')[0], `<b>сб, 2 января (${count || '-'})</b>`);
    assert.equal(first.split('\n').length, count ? 2 : 1);
    if (count) assert.equal(first.split('\n')[1].split(', ').length, count);
    assert.doesNotMatch(text, /<b>_Имя_/);
    if (count) assert.match(text, /Анна &amp; &lt;b&gt;_Имя_&lt;\/b&gt;/);
  }
  const special = formatSummary(dates.map(date => ({ date, names: Array(20).fill('&<>'.repeat(8)) })));
  const parsed = special.replace(/<\/?b>|<a href="[^"]+">|<\/a>/g, '').replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&');
  assert.ok(parsed.length <= 4096);
  assert.equal(parsed.match(/ \(20\)\n/g)?.length, 7);
});

test('refresh re-reads data and edits the original message; not-modified is harmless', async () => {
  let version = 0;
  const f = fixture({ firestore(date, mark) {
    if (date === 'registry') version++;
    if (date === '2027-01-02') return Response.json((version === 1 ? ['a'] : ['b', 'c']).map(id => mark(id, stamp + '000Z')));
    if (date === '2027-01-03' && version === 1) return Response.json([mark('a', stamp + '000Z')]);
  }, telegram(method) {
    if (method === 'editMessageText') return Response.json({ ok: false, error_code: 400,
      description: 'Bad Request: message is not modified' }, { status: 400 });
  } });
  await f.send(command('/summary'));
  await f.send(callback());
  const [send, edit, ack] = f.calls.telegram;
  assert.match(send.params.text, /Аня/);
  assert.match(send.params.text, /послезавтра \(1\)/);
  assert.equal(edit.method, 'editMessageText');
  assert.equal(edit.params.chat_id, '100');
  assert.equal(edit.params.message_id, 42);
  assert.match(edit.params.text, /завтра \(2\)<\/b>\nБорис, Саша/);
  assert.match(edit.params.text, /послезавтра \(-\)/);
  assert.deepEqual(f.calls.dates, [...weekDates(new Date(clock)), ...weekDates(new Date(clock))]);
  assert.equal(edit.params.parse_mode, 'HTML');
  assert.match(ack.params.text, /актуальна/);
  assert.equal(f.calls.oauth, 1);
  assert.equal(f.calls.registry, 2);
  assert.equal(f.calls.logs.length, 0);
});

test('concurrent callbacks edit once; another user cannot edit the message', async () => {
  let release;
  let entered;
  const gate = new Promise(resolve => { release = resolve; });
  const started = new Promise(resolve => { entered = resolve; });
  const f = fixture({ async firestore(date) { if (date === 'registry') { entered(); await gate; } } });
  const first = f.send(callback());
  await started;
  await f.send(callback('q2'));
  await f.send(callback('q3', 101));
  release();
  await first;
  assert.equal(f.calls.registry, 1);
  assert.equal(f.calls.telegram.filter(c => c.method === 'editMessageText').length, 1);
  assert.equal(f.calls.telegram.filter(c => c.method === 'answerCallbackQuery').length, 3);
});

test('permanent read failures do not turn into empty summaries or overwrite messages', async () => {
  const f = fixture({ firestore() { return Response.json({ error: {} }, { status: 403 }); } });
  assert.equal((await f.send(command('/summary'))).status, 200);
  assert.equal((await f.send(callback())).status, 200);
  assert.deepEqual(f.calls.telegram.map(c => c.method), ['sendMessage', 'answerCallbackQuery']);
  assert.match(f.calls.telegram[0].params.text, /Не удалось/);
  assert.match(f.calls.telegram[1].params.text, /Не удалось/);
  assert.deepEqual(f.calls.logs, ['summary-read-failed', 'callback-refresh-failed']);
});

test('daily broadcast paginates subscribers, handles 429 and removes blocked users; repeats skip claimed sends', async () => {
  let tries = 0;
  const f = fixture({ kvPage: 2, telegram(method, params) {
    assert.equal(method, 'sendMessage');
    if (params.chat_id === '100' && tries++ === 0) {
      return Response.json({ ok: false, error_code: 429, parameters: { retry_after: 1 } }, { status: 429 });
    }
    if (params.chat_id === '102') return Response.json({ ok: false, error_code: 403 }, { status: 403 });
  } });
  for (const id of [100, 101, 102]) f.kv.set('subscriber:' + id, '1');
  await Promise.all([f.worker.scheduled(cron, f.env), f.worker.scheduled(cron, f.env)]);
  assert.deepEqual(f.calls.telegram.map(c => c.params.chat_id), ['100', '100', '101', '102']);
  assert.equal(f.calls.pauses.filter(ms => ms === 1000).length, 1);
  assert.equal(f.calls.list, 2);
  assert.equal(f.calls.registry, 1);
  assert.deepEqual(f.calls.dates, weekDates(new Date(clock)));
  assert.ok(!f.kv.has('subscriber:102'));
  for (const call of f.calls.telegram) assert.ok(call.params.reply_markup.inline_keyboard.length);
  await f.worker.scheduled(cron, f.env);
  assert.equal(f.calls.telegram.length, 4);
});

test('ambiguous send failure is not retried on rerun; other subscribers still get a summary', async () => {
  const f = fixture({ telegram(_, params) {
    if (params.chat_id === '100') throw new Error('network error including ' + fakeToken);
  } });
  for (const id of [100, 101]) f.kv.set('subscriber:' + id, '1');
  await assert.rejects(f.worker.scheduled(cron, f.env), /^Error: GoOffice daily broadcast failed$/);
  await f.worker.scheduled(cron, f.env);
  assert.deepEqual(f.calls.telegram.map(c => c.params.chat_id), ['100', '101']);
  assert.deepEqual(f.calls.logs, ['daily-send-not-confirmed', 'daily-broadcast-failed']);
});

test('bad cron, stale events and read failures do not send daily messages', async () => {
  const f = fixture({ firestore: () => Response.json({ error: {} }, { status: 403 }) });
  f.kv.set('subscriber:100', '1');
  await f.worker.scheduled({ ...cron, cron: '* * * * *' }, f.env);
  await f.worker.scheduled({ ...cron, scheduledTime: clock - 86400000 }, f.env);
  assert.equal(f.calls.oauth, 0);
  await assert.rejects(f.worker.scheduled(cron, f.env), /broadcast failed/);
  assert.equal(f.calls.telegram.length, 0);
  assert.equal(f.kv.size, 1);
});

test('REST empty arrays, readTime-only and done frames are empty; error frames retry', async () => {
  for (const rows of [[], [{ readTime: '2027-01-01T01:00:00Z' }], [{ done: true }]]) {
    const f = fixture({ firestore(date) { if (date !== 'registry') return Response.json(rows); } });
    assert.equal((await f.send(command('/summary'))).status, 200);
    assert.equal(f.calls.telegram[0].params.text.match(/ \(-\)<\/b>/g)?.length, 7);
    assert.equal(f.calls.dates.length, 7);
  }
  const f = fixture({ firestore(date) {
    if (date !== 'registry') return Response.json([{ readTime: '2027-01-01T01:00:00Z' }, { error: { code: 14 } }]);
  } });
  assert.equal((await f.send(command('/summary'))).status, 503);
  assert.equal(f.calls.telegram.length, 0);
  assert.equal(f.kv.size, 0);
});

test('duplicate update_id does not send a second start, summary or callback response', async () => {
  const f = fixture();
  const start = { ...command('/start'), update_id: 500 };
  const summary = { ...command('/summary'), update_id: 501 };
  const button = { ...callback(), update_id: 502 };
  for (const update of [start, start, summary, summary, button, button]) assert.equal((await f.send(update)).status, 200);
  assert.deepEqual(f.calls.telegram.map(x => x.method), ['sendMessage', 'editMessageText', 'editMessageText', 'answerCallbackQuery']);
  assert.equal(f.kv.get('update:500'), 'sent');
  assert.equal(f.kv.get('update:501'), 'sent');
  assert.equal(f.kv.get('update:502'), 'done');
});

test('a concurrent duplicate waits for a confirmed webhook outcome by returning 503', async () => {
  let release, enter;
  const started = new Promise(resolve => { enter = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  const f = fixture({ async telegram() { enter(); await gate; } });
  const update = { ...command('/start'), update_id: 500 };
  const first = f.send(update);
  await started;
  assert.equal((await f.send(update)).status, 503);
  release();
  assert.equal((await first).status, 200);
  assert.equal((await f.send(update)).status, 200);
  assert.equal(f.calls.telegram.length, 1);
});

test('temporary Firestore error preserves summary for webhook retry and never sends false empty data', async () => {
  let fail = true;
  const f = fixture({ firestore() {
    if (fail) return Response.json({ error: {} }, { status: 503 });
  } });
  const update = { ...command('/summary'), update_id: 500 };
  assert.equal((await f.send(update)).status, 503);
  assert.equal(f.kv.has('update:500'), false);
  assert.equal(f.calls.telegram.length, 0);
  fail = false;
  assert.equal((await f.send(update)).status, 200);
  assert.equal((await f.send(update)).status, 200);
  assert.equal(f.calls.telegram.length, 1);
});

const rateLimit = seconds => Response.json({ ok: false, error_code: 429, parameters: { retry_after: seconds } }, { status: 429 });

test('429 keeps webhook retryable, respects cooldown, and does not reapply an older subscription change', async () => {
  let limited = true;
  const f = fixture({ telegram(_, params) {
    if (limited && /Дизайнеры планируют/.test(params.text)) return rateLimit(10);
  } });
  const update = { ...command('/start'), update_id: 500 };
  assert.equal((await f.send(update)).status, 503);
  assert.match(f.kv.get('update:500'), /^retry:/);
  assert.equal((await f.send(update)).status, 503);
  assert.equal(f.calls.telegram.length, 1);
  assert.equal((await f.send(command('/stop'))).status, 200);
  f.advance(10000);
  limited = false;
  assert.equal((await f.send(update)).status, 200);
  assert.equal((await f.send(update)).status, 200);
  assert.equal(f.kv.get('update:500'), 'done');
  assert.equal(f.kv.has('subscriber:100'), false);
  assert.equal(f.calls.telegram.length, 2);
});

test('a transient KV failure does not drop a command before sending or duplicate it after sending', async () => {
  const f = fixture();
  const put = f.env.SUBSCRIBERS.put;
  let rejectPending = true;
  let rejectSent = true;
  f.env.SUBSCRIBERS.put = async (key, state, options) => {
    if (key === 'update:500' && state === 'pending' && rejectPending) {
      rejectPending = false;
      throw new Error('temporary pending write failure');
    }
    if (key === 'update:500' && state === 'sent' && rejectSent) {
      rejectSent = false;
      throw new Error('temporary sent write failure');
    }
    return put(key, state, options);
  };
  const update = { ...command('/start'), update_id: 500 };
  assert.equal((await f.send(update)).status, 503);
  assert.equal(f.calls.telegram.length, 0);
  assert.equal((await f.send(update)).status, 200);
  assert.equal((await f.send(update)).status, 200);
  assert.equal(f.kv.get('update:500'), 'sent');
  assert.equal(f.calls.telegram.length, 1);
});

test('a 429 on summary is retried after cooldown and sends only one successful response', async () => {
  let count = 0;
  const f = fixture({ telegram() { if (++count === 1) return rateLimit(10); } });
  const update = { ...command('/summary'), update_id: 500 };
  assert.equal((await f.send(update)).status, 503);
  f.advance(10000);
  assert.equal((await f.send(update)).status, 200);
  assert.equal((await f.send(update)).status, 200);
  assert.equal(f.kv.get('update:500'), 'sent');
  assert.equal(count, 2);
});

test('daily 429 survives rerun and sends once after cooldown without losing untouched recipients', async () => {
  let limited = true;
  const f = fixture({ telegram() { if (limited) return rateLimit(60); } });
  for (const id of [100, 101]) f.kv.set('subscriber:' + id, '1');
  await assert.rejects(f.worker.scheduled(cron, f.env), /broadcast failed/);
  assert.match(f.kv.get('delivery:2027-01-01:100'), /^retry:/);
  assert.equal(f.kv.has('delivery:2027-01-01:101'), false);
  await assert.rejects(f.worker.scheduled(cron, f.env), /broadcast failed/);
  assert.equal(f.calls.telegram.length, 1);
  limited = false;
  f.advance(60000);
  await f.worker.scheduled(cron, f.env);
  await f.worker.scheduled(cron, f.env);
  assert.deepEqual(f.calls.telegram.map(c => c.params.chat_id), ['100', '100', '101']);
  assert.equal(f.kv.get('delivery:2027-01-01:100'), 'sent');
  assert.equal(f.kv.get('delivery:2027-01-01:101'), 'sent');
});

test('ambiguous Telegram 5xx and transport errors are not retried by duplicate webhooks', async () => {
  for (const telegram of [
    () => Response.json({ ok: false, error_code: 503 }, { status: 503 }),
    () => { throw new Error('possibly sent: ' + fakeToken); },
  ]) {
    const f = fixture({ telegram });
    const update = { ...command('/summary'), update_id: 500 };
    assert.equal((await f.send(update)).status, 200);
    assert.equal((await f.send(update)).status, 200);
    assert.equal(f.calls.telegram.length, 1);
    assert.equal(f.kv.get('update:500'), 'unknown');
    assert.deepEqual(f.calls.logs, ['webhook-send-not-confirmed']);
  }
});

test('start logs safe Telegram API codes, including exhausted 429 and non-JSON HTTP failures', async () => {
  const sensitive = `https://api.telegram.org/bot${fakeToken}/sendMessage Authorization: Bearer ${secret}; chat_id=123987`;
  for (const [status, reason, webhookStatus] of [
    [401, 'telegram_401', 200], [403, 'telegram_403', 200],
    [429, 'telegram_429', 503], [503, 'telegram_5xx', 200], [400, 'telegram_4xx', 200],
  ]) {
    const f = fixture({ telegram: () => Response.json({
      ok: false, error_code: status, description: sensitive, parameters: { retry_after: 30 },
    }, { status }) });
    assert.equal((await f.send(command('/start', 123987))).status, webhookStatus);
    assert.deepEqual(f.calls.diagnostics, [{
      event: 'webhook-send-not-confirmed', reason, httpStatus: status, telegramCode: status,
    }]);
    assert.equal(f.calls.dates.length, 7);
  }
  for (const [status, reason] of [[502, 'telegram_5xx'], [200, 'telegram_invalid_response']]) {
    const f = fixture({ telegram: () => new Response(sensitive, { status }) });
    assert.equal((await f.send(command('/start'))).status, 200);
    assert.deepEqual(f.calls.diagnostics, [{ event: 'webhook-send-not-confirmed', reason, httpStatus: status }]);
  }
});

test('start distinguishes timeout, network and malformed token without logging raw exceptions', async () => {
  for (const [error, reason] of [
    [new TypeError('fetch failed: ' + fakeToken), 'telegram_network_error'],
    [new DOMException(secret, 'TimeoutError'), 'telegram_timeout'],
  ]) {
    const f = fixture({ telegram() { throw error; } });
    assert.equal((await f.send(command('/start'))).status, 200);
    assert.deepEqual(f.calls.diagnostics, [{ event: 'webhook-send-not-confirmed', reason }]);
  }
  const f = fixture();
  f.env.TELEGRAM_BOT_TOKEN = secret;
  assert.equal((await f.send(command('/start'))).status, 200);
  assert.deepEqual(f.calls.diagnostics, [
    { event: 'webhook-send-not-confirmed', reason: 'telegram_token_missing_or_malformed' },
  ]);
  assert.equal(f.calls.telegram.length, 0);
});

test('KV and unrelated processing errors stay separate and log no original details', async () => {
  const f = fixture();
  f.env.SUBSCRIBERS.get = async () => { throw new Error('KV error: subscriber:123987 ' + secret); };
  assert.equal((await f.send(command('/start', 123987))).status, 503);
  assert.deepEqual(f.calls.diagnostics, [{ event: 'webhook-action-failed', reason: 'kv_error', operation: 'get' }]);
  const g = fixture();
  g.env.SUBSCRIBERS.get = async () => ({ unexpected: secret });
  assert.equal((await g.send(command('/start'))).status, 503);
  assert.deepEqual(g.calls.diagnostics, [{ event: 'webhook-action-failed', reason: 'processing_error' }]);
});

test('Telegram error and final KV write failure are both logged without leaking either payload', async () => {
  const f = fixture({ telegram: () => Response.json({ ok: false, error_code: 401, description: fakeToken }, { status: 401 }) });
  const put = f.env.SUBSCRIBERS.put;
  f.env.SUBSCRIBERS.put = async (key, value, options) => {
    if (value === 'rejected') throw new Error('KV rejected: ' + key + secret);
    return put(key, value, options);
  };
  assert.equal((await f.send(command('/start'))).status, 503);
  assert.deepEqual(f.calls.diagnostics, [
    { event: 'webhook-send-not-confirmed', reason: 'telegram_401', httpStatus: 401, telegramCode: 401 },
    { event: 'delivery-state-write-retrying', reason: 'kv_error', operation: 'put' },
    { event: 'webhook-action-failed', reason: 'kv_error', operation: 'put' },
  ]);
});

test('commands and daily refresh edit one remembered summary without resending', async () => {
  const f = fixture();
  await f.send(command('/summary'));
  assert.equal(f.kv.get('summary-message:100'), '42');
  await f.send(command('/summary'));
  f.kv.set('subscriber:100', '1');
  await f.worker.scheduled(cron, f.env);
  await f.worker.scheduled(cron, f.env);
  assert.equal(f.calls.telegram.filter(call => call.method === 'sendMessage').length, 1);
  const edits = f.calls.telegram.filter(call => call.method === 'editMessageText');
  assert.equal(edits.length, 2);
  assert.ok(edits.every(call => call.params.message_id === 42));
  assert.ok(edits.every(call => call.params.reply_markup.inline_keyboard.at(-1)[0].text === 'Обновить сводку'));
});

test('a deleted summary is replaced; ambiguous edit failures never create duplicates', async () => {
  for (const deleted of [true, false]) {
    const f = fixture({ telegram(method) {
      if (method === 'editMessageText') return Response.json({ ok: false, error_code: deleted ? 400 : 503,
        description: deleted ? 'Bad Request: message to edit not found' : 'Unavailable' }, { status: deleted ? 400 : 503 });
    } });
    await f.send(command('/summary'));
    await f.send(command('/summary'));
    assert.equal(f.calls.telegram.filter(call => call.method === 'sendMessage').length, deleted ? 2 : 1);
  }
});
