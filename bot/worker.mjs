const SITE = 'https://covtorking.ru/otmechalka/';
const PROJECT = 'gooffice-5f6c0';
const OAUTH = 'https://oauth2.googleapis.com/token';
const CRON = '0 17 * * *';
const GROUP_USERNAME = 'goofficewow';
const REFRESH = 'gooffice:refresh';
const BUTTON = { inline_keyboard: [[{ text: 'Обновить сводку', callback_data: REFRESH }]] };
const MOSCOW = 'Europe/Moscow';
const DATE = new Intl.DateTimeFormat('en-CA', { timeZone: MOSCOW, year: 'numeric', month: '2-digit', day: '2-digit' });
const LABEL = new Intl.DateTimeFormat('ru-RU', { timeZone: 'UTC', weekday: 'short', day: 'numeric', month: 'long' });
const WEEKDAY = new Intl.DateTimeFormat('ru-RU', { timeZone: 'UTC', weekday: 'short' });
const enc = new TextEncoder();
const isCommunityGroup = chat => ['group', 'supergroup'].includes(chat?.type) &&
  typeof chat.username === 'string' && chat.username.toLowerCase() === GROUP_USERNAME;
const chatId = chat => {
  if (!Number.isSafeInteger(chat?.id)) return null;
  if (chat.type === 'private' && chat.id > 0) return String(chat.id);
  if (isCommunityGroup(chat) && chat.id < 0) return String(chat.id);
  return null;
};
const subscriberKey = id => 'subscriber:' + id;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const STATE_TTL = 3 * 86400;
const KV_WRITE_GAP = 1100;
const busyState = state => state !== null && !state.startsWith('retry:');
const retryAt = state => state?.startsWith('retry:') ? Number(state.slice(6)) : 0;
const transientStatus = status => status === 408 || status === 429 || status >= 500;

function moscowToday(now) {
  const parts = Object.fromEntries(DATE.formatToParts(now).map(p => [p.type, p.value]));
  return `${parts.year}-${parts.month}-${parts.day}`;
}

export function weekDates(now) {
  const start = Date.parse(moscowToday(now) + 'T00:00:00Z');
  return Array.from({ length: 7 }, (_, i) => new Date(start + (i + 1) * 86400000).toISOString().slice(0, 10));
}

function b64url(bytes) {
  return btoa(String.fromCharCode(...bytes)).replace(/=+$/, '').replaceAll('+', '-').replaceAll('/', '_');
}

function equalSecret(actual, expected) {
  if (!/^[A-Za-z0-9_-]{1,256}$/.test(expected || '') || !actual || actual.length > 256) return false;
  let difference = actual.length ^ expected.length;
  for (let i = 0; i < expected.length; i++) difference |= expected.charCodeAt(i) ^ (actual.charCodeAt(i) || 0);
  return difference === 0;
}

class DiagnosticError extends Error {
  constructor(details) {
    super(details.reason);
    this.details = details;
  }
}

class TelegramError extends DiagnosticError {
  constructor(kind, retryAfter = 0, details = { reason: 'telegram_rate_limit_cooldown' }) {
    super(details);
    this.kind = kind;
    this.retryAfter = retryAfter;
  }
}

class TemporaryReadError extends Error { }

const safeStatus = status => Number.isInteger(status) && status >= 100 && status <= 599;

function telegramDetails(status, apiCode) {
  const code = safeStatus(apiCode) ? apiCode : status;
  const reason = [401, 403, 429].includes(code) ? 'telegram_' + code :
    code >= 500 && code <= 599 ? 'telegram_5xx' :
    code >= 400 && code < 500 ? 'telegram_4xx' : 'telegram_invalid_response';
  return { reason, ...(safeStatus(status) ? { httpStatus: status } : {}),
    ...(safeStatus(apiCode) ? { telegramCode: apiCode } : {}) };
}

function stampKey(stamp) {
  const match = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,9}))?Z$/.exec(stamp ?? '');
  if (!match) throw new Error('Invalid Firestore timestamp');
  return match[1] + (match[2] ?? '').padEnd(9, '0');
}
const cmp = (a, b) => a < b ? -1 : a > b ? 1 : 0;
const escapeHtml = text => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

export function formatSummary(days) {
  const heading = 'Дизайнеры планируют походы в офис';
  const tail = '\n\nОтмечайтесь, в какой день удобно пойти: ';
  const clean = name => name.replace(/[\u0000-\u001F\u007F\u202A-\u202E\u2066-\u2069]/g, ' ').trim();
  const short = (value, max) => {
    const chars = Array.from(value);
    return chars.length > max ? chars.slice(0, max - 1).join('') + '…' : value;
  };
  const blocks = days.map(({ date, names }, index) => {
    const day = new Date(date + 'T00:00:00Z');
    const relative = ['завтра', 'послезавтра'][index];
    const label = relative ? `${WEEKDAY.format(day)}, ${relative}` : LABEL.format(day);
    return { title: `${label} (${names.length || '-'})`, names: names.map(clean) };
  });
  const render = (max, html) => {
    const encode = html ? escapeHtml : text => text;
    const bold = text => html ? `<b>${encode(text)}</b>` : text;
    const site = html ? `<a href="${SITE}">${SITE}</a>` : SITE;
    return bold(heading) + '\n\n' + blocks.map(({ title, names }) =>
      bold(title) + (names.length ? '\n' + names.map(name => encode(short(name, max))).join(', ') : '')
    ).join('\n\n') + encode(tail) + site;
  };
  // Telegram counts the text after parsing HTML. Shorten names only if needed.
  for (const max of [Infinity, 24, 20, 16, 12, 8]) {
    if (render(max, false).length <= 4096) return render(max, true);
  }
  throw new Error('Summary exceeds Telegram limit');
}

export function createWorker({ request = (url, options) => fetch(url, options), now = () => Date.now(),
  pause = sleep, log = (event, details) => console.warn({ event, ...details }) } = {}) {
  let tokenEntry;
  const refreshing = new Set();
  const daily = new Set();
  const processing = new Set();
  // Only internally generated labels and bounded numeric status codes reach logs.
  const report = (event, error) => log(event,
    error instanceof DiagnosticError ? error.details : { reason: 'processing_error' });

  async function kvCall(kv, operation, ...args) {
    try { return await kv[operation](...args); }
    catch { throw new DiagnosticError({ reason: 'kv_error', operation }); }
  }

  async function json(url, init, service) {
    const signal = AbortSignal.timeout(5000);
    let response;
    const transportError = error => {
      // Never propagate a fetch exception: it may include the bot token in the URL.
      if (service !== 'Telegram') return new TemporaryReadError(service + ' transport error');
      const timeout = signal.aborted || error?.name === 'TimeoutError' || error?.name === 'AbortError';
      return new DiagnosticError({ reason: timeout ? 'telegram_timeout' : 'telegram_network_error' });
    };
    try {
      response = await request(url, { ...init, redirect: 'manual', signal });
    } catch (error) { throw transportError(error); }
    try {
      return { status: response.status, ok: response.ok, body: await response.json() };
    } catch (error) {
      if (service !== 'Telegram' || signal.aborted || error?.name === 'TimeoutError' ||
        error?.name === 'AbortError' || error?.name === 'TypeError') throw transportError(error);
      throw new DiagnosticError(telegramDetails(response.status));
    }
  }

  async function exchange(secret) {
    const account = JSON.parse(secret);
    if (typeof account.client_email !== 'string' || typeof account.private_key !== 'string') throw new Error('Invalid service account');
    const pem = /^-----BEGIN PRIVATE KEY-----\s+([A-Za-z0-9+/=\s]+)\s+-----END PRIVATE KEY-----\s*$/.exec(account.private_key);
    if (!pem) throw new Error('Invalid PKCS#8 key');
    const key = await crypto.subtle.importKey('pkcs8', Uint8Array.from(atob(pem[1].replace(/\s/g, '')), ch => ch.charCodeAt(0)),
      { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
    const issued = Math.floor(now() / 1000);
    const header = { alg: 'RS256', typ: 'JWT', ...(account.private_key_id ? { kid: account.private_key_id } : {}) };
    const claims = {
      iss: account.client_email, scope: 'https://www.googleapis.com/auth/datastore',
      aud: OAUTH, iat: issued, exp: issued + 3600
    };
    const unsigned = [header, claims].map(value => b64url(enc.encode(JSON.stringify(value)))).join('.');
    const signature = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, enc.encode(unsigned));
    const assertion = unsigned + '.' + b64url(new Uint8Array(signature));
    const { ok, status, body } = await json(OAUTH, {
      method: 'POST', body: new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion,
      })
    }, 'OAuth');
    if (transientStatus(status)) throw new TemporaryReadError('OAuth temporarily unavailable');
    if (!ok || typeof body?.access_token !== 'string' || !Number.isFinite(body.expires_in) || body.expires_in <= 0) {
      throw new Error('OAuth token unavailable');
    }
    return { token: body.access_token, expires: now() + body.expires_in * 1000 };
  }

  async function accessToken(env) {
    const secret = env.FIREBASE_SERVICE_ACCOUNT_JSON;
    // Cache the resolved value, not an I/O promise owned by another invocation.
    if (!tokenEntry || tokenEntry.secret !== secret || tokenEntry.expires <= now() + 60000) {
      tokenEntry = { secret, ...await exchange(secret) };
    }
    return tokenEntry.token;
  }

  async function telegram(env, method, params, retryBudget = 2000) {
    if (!/^\d+:[A-Za-z0-9_-]+$/.test(env.TELEGRAM_BOT_TOKEN ?? '')) {
      throw new DiagnosticError({ reason: 'telegram_token_missing_or_malformed' });
    }
    for (let attempt = 0; ; attempt++) {
      const { status, ok, body } = await json(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/${method}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(params),
      }, 'Telegram');
      if (ok && body?.ok === true) return body.result;
      const code = body?.error_code ?? status;
      const confirmed = body?.ok === false && Number.isInteger(body.error_code);
      const details = telegramDetails(status, confirmed ? code : undefined);
      if (confirmed && code === 400 && method === 'editMessageText' && /^Bad Request: message is not modified\b/i.test(body?.description ?? '')) return;
      if (confirmed && code === 429) {
        const seconds = body.parameters?.retry_after;
        const delay = Number.isSafeInteger(seconds) && seconds > 0 ? seconds * 1000 : 30000;
        if (attempt < 2 && delay <= retryBudget) {
          retryBudget -= delay;
          await pause(delay);
          continue;
        }
        throw new TelegramError('rate limited', delay, details);
      }
      if (confirmed && code >= 400 && code < 500 && !transientStatus(code)) {
        throw new TelegramError(code === 403 ? 'blocked' : 'rejected', 0, details);
      }
      throw new TelegramError('unknown outcome', 0, details);
    }
  }

  async function summary(env) {
    if (env.FIREBASE_PROJECT_ID !== PROJECT) throw new Error('Invalid Firebase project');
    const dates = weekDates(new Date(now()));
    const root = `projects/${PROJECT}/databases/(default)/documents`;
    const token = await accessToken(env);
    let renewed;
    const firestore = async (path, query) => {
      const run = async token => json('https://firestore.googleapis.com/v1/' + root + path, {
        method: query ? 'POST' : 'GET',
        headers: { Authorization: 'Bearer ' + token, ...(query ? { 'Content-Type': 'application/json' } : {}) },
        ...(query ? { body: JSON.stringify({ structuredQuery: query }) } : {}),
      }, 'Firestore');
      let result = await run(token);
      if (result.status === 401) {
        if (tokenEntry?.token === token) tokenEntry = undefined;
        renewed ??= accessToken(env);
        result = await run(await renewed);
      }
      if (transientStatus(result.status)) throw new TemporaryReadError('Firestore temporarily unavailable');
      if (!result.ok) throw new Error('Firestore read failed');
      return result.body;
    };
    const registry = await firestore('/team/registry');
    if (registry?.fields?.version?.integerValue !== '1') throw new Error('Unsupported registry');
    const profiles = registry.fields.profiles?.mapValue;
    if (!profiles) throw new Error('Missing registry profiles');
    const names = new Map(Object.entries(profiles.fields ?? {}).map(([id, profile]) => {
      const fields = profile?.mapValue?.fields;
      if (!id || id.includes('/') || fields?.id?.stringValue !== id ||
        typeof fields.name?.stringValue !== 'string' || !fields.name.stringValue.trim()) throw new Error('Invalid registry profile');
      return [id, fields.name.stringValue];
    }));
    if (names.size > 20) throw new Error('Registry exceeds 20 profiles');
    if (!names.size) return formatSummary(dates.map(date => ({ date, names: [] })));
    const days = [];
    // Keep no more than four Firestore requests open at once.
    for (let i = 0; i < dates.length; i += 4) {
      const chunk = await Promise.all(dates.slice(i, i + 4).map(async date => {
        const prefix = `${root}/days/${date}/marks/`;
        const rows = await firestore(`/days/${date}:runQuery`, {
          from: [{ collectionId: 'marks' }],
          where: {
            fieldFilter: {
              field: { fieldPath: '__name__' }, op: 'IN',
              value: { arrayValue: { values: [...names.keys()].map(id => ({ referenceValue: prefix + id })) } }
            }
          },
          limit: 20,
        });
        // A normal empty stream has a readTime-only frame. Also tolerate [].
        if (!Array.isArray(rows) || rows.some(row => !row || typeof row !== 'object' || Array.isArray(row) ||
          row.error || (!row.document && typeof row.readTime !== 'string' && row.done !== true))) {
          throw new TemporaryReadError('Invalid marks response');
        }
        const marks = [];
        for (const { document } of rows) {
          if (!document) continue;
          if (typeof document.name !== 'string' || !document.name.startsWith(prefix)) throw new Error('Invalid mark path');
          const id = document.name.slice(prefix.length);
          if (!names.has(id)) continue;
          if (document.fields?.memberId?.stringValue !== id) throw new Error('Mark ID mismatch');
          marks.push({ id, time: stampKey(document.fields?.createdAt?.timestampValue) });
        }
        marks.sort((a, b) => cmp(a.time, b.time) || cmp(a.id, b.id));
        return { date, names: marks.map(mark => names.get(mark.id)) };
      }));
      days.push(...chunk);
    }
    return formatSummary(days);
  }

  const paramsFor = text => ({ text, parse_mode: 'HTML', reply_markup: BUTTON, link_preview_options: { is_disabled: true } });
  function getCommand(message) {
    const id = chatId(message?.chat);
    if (!id || typeof message.text !== 'string') return;
    const action = /^\/(start|stop|summary)(?:@gooffice_updates_bot)?(?:\s|$)/i.exec(message.text)?.[1]?.toLowerCase();
    if (action) return {
      id, action, group: isCommunityGroup(message.chat),
      actor: message.from,
      anonymousAdmin: message.sender_chat?.id === message.chat.id
    };
  }

  async function canManageGroup(command, env) {
    if (command.anonymousAdmin) return true;
    if (!Number.isSafeInteger(command.actor?.id) || command.actor.id <= 0 || command.actor.is_bot) return false;
    const administrators = await telegram(env, 'getChatAdministrators', { chat_id: command.id });
    return Array.isArray(administrators) && administrators.some(member =>
      ['creator', 'administrator'].includes(member.status) && member.user?.id === command.actor.id);
  }

  async function prepareCommand(command, env, alreadyApplied) {
    const { id, action, group } = command;
    if (group && action !== 'summary' && !await canManageGroup(command, env)) {
      return { chat_id: id, text: 'Включать и выключать сводку для чата может только его администратор.' };
    }
    if (action === 'start') {
      if (!alreadyApplied && await kvCall(env.SUBSCRIBERS, 'get', subscriberKey(id)) === null) {
        await kvCall(env.SUBSCRIBERS, 'put', subscriberKey(id), '1');
      }
      return { chat_id: id, text: group
        ? 'Чат подписан на сводку GoOffice. Она будет приходить ежедневно в 20:00 по Москве. /summary@gooffice_updates_bot — сводка сейчас, /stop@gooffice_updates_bot — отключить рассылку для чата.'
        : 'Вы подписаны на сводку GoOffice. Она приходит ежедневно в 20:00 по Москве. /summary — сводка сейчас, /stop — отписаться.' };
    } else if (action === 'stop') {
      if (!alreadyApplied) await kvCall(env.SUBSCRIBERS, 'delete', subscriberKey(id));
      return { chat_id: id, text: group
        ? 'Ежедневная сводка для чата отключена. Включить снова: /start@gooffice_updates_bot. Личные подписки участников сохранены.'
        : 'Вы отписались от ежедневной сводки. Подписаться снова можно через /start.' };
    } else {
      let text;
      try { text = await summary(env); }
      catch (error) {
        report('summary-read-failed', error);
        if (error instanceof TemporaryReadError) throw error;
        return { chat_id: id, text: 'Не удалось прочитать отметки. Попробуйте /summary чуть позже.' };
      }
      return { chat_id: id, ...paramsFor(text) };
    }
  }

  const saveState = (kv, key, state) => kvCall(kv, 'put', key, state, { expirationTtl: STATE_TTL });

  async function deliver(env, key, params, budget, failureEvent) {
    const kv = env.SUBSCRIBERS;
    await saveState(kv, key, 'pending');
    const started = now();
    let state = 'sent';
    let failure;
    let notBefore = 0;
    try { await telegram(env, 'sendMessage', params, budget); }
    catch (error) {
      failure = error;
      report(failureEvent, error);
      if (error.kind === 'rate limited') {
        notBefore = now() + error.retryAfter;
      } else {
        state = error.kind === 'blocked' || error.kind === 'rejected' ? 'rejected' : 'unknown';
      }
    }
    // Workers KV allows at most one write per second per key.
    const gap = KV_WRITE_GAP - (now() - started);
    if (gap > 0) await pause(gap);
    const finish = () => {
      if (notBefore) state = 'retry:' + Math.max(notBefore, now() + KV_WRITE_GAP);
      return saveState(kv, key, state);
    };
    try { await finish(); }
    catch (error) {
      report('delivery-state-write-retrying', error);
      await pause(KV_WRITE_GAP);
      await finish();
    }
    return { state, failure };
  }

  async function callback(update, env) {
    if (typeof update?.id !== 'string') return;
    const id = chatId(update.message?.chat);
    const messageId = update.message?.message_id;
    const answer = text => telegram(env, 'answerCallbackQuery', { callback_query_id: update.id, text })
      .catch(error => report('callback-answer-failed', error));
    const actor = update.from;
    const validActor = actor && Number.isSafeInteger(actor.id) && actor.id > 0 && !actor.is_bot;
    const allowedActor = isCommunityGroup(update.message?.chat) ? validActor : String(actor?.id) === id;
    if (!id || !allowedActor || !Number.isSafeInteger(messageId) || messageId <= 0 || update.data !== REFRESH) {
      await answer('Эта кнопка недоступна.');
      return;
    }
    const key = id + ':' + messageId;
    const pending = 'Обновляю сводку…';
    if (refreshing.has(key)) {
      await answer(pending);
      return;
    }
    refreshing.add(key);
    const work = (async () => {
      try {
        const text = await summary(env);
        await telegram(env, 'editMessageText', { chat_id: id, message_id: messageId, ...paramsFor(text) });
        return 'Сводка актуальна.';
      } catch (error) {
        report('callback-refresh-failed', error);
        return 'Не удалось обновить. Попробуйте ещё раз.';
      }
    })();
    // Acknowledge slow reads promptly; only the existing message can be changed.
    let timer;
    try {
      const result = await Promise.race([work, new Promise(resolve => { timer = setTimeout(() => resolve(pending), 2500); })]);
      await answer(result);
      await work;
    } finally {
      clearTimeout(timer);
      refreshing.delete(key);
    }
  }

  async function broadcast(date, env) {
    const kv = env.SUBSCRIBERS;
    let cursor, text, failed = 0;
    do {
      const page = await kvCall(kv, 'list', { prefix: 'subscriber:', limit: 100, ...(cursor ? { cursor } : {}) });
      const ids = page.keys.map(key => /^subscriber:(-?[1-9]\d*)$/.exec(key.name)?.[1]).filter(Boolean);
      const keys = ids.map(id => `delivery:${date}:${id}`);
      const claimed = keys.length ? await kvCall(kv, 'get', keys) : new Map();
      for (let i = 0; i < ids.length; i++) {
        const state = claimed.get(keys[i]) ?? null;
        if (busyState(state)) continue;
        if (retryAt(state) > now()) throw new TelegramError('rate limited');
        text ??= await summary(env);
        try {
          const { failure } = await deliver(env, keys[i], { chat_id: ids[i], ...paramsFor(text) }, 30000, 'daily-send-not-confirmed');
          if (failure?.kind === 'rate limited') throw failure;
          if (failure?.kind === 'blocked') await kvCall(kv, 'delete', subscriberKey(ids[i]));
          else if (failure) failed++;
        } catch (error) {
          if (error.kind === 'rate limited') throw error; // Respect a bot-wide cooldown.
          report('daily-delivery-failed', error);
          failed++;
        }
      }
      if (page.list_complete) break;
      if (!page.cursor || page.cursor === cursor) throw new Error('KV pagination stalled');
      cursor = page.cursor;
    } while (true);
    if (failed) throw new Error('Some daily deliveries failed');
  }

  return {
    async fetch(req, env) {
      if (new URL(req.url).pathname !== '/webhook') return new Response(null, { status: 404 });
      if (req.method !== 'POST') return new Response(null, { status: 405, headers: { Allow: 'POST' } });
      if (!equalSecret(req.headers.get('X-Telegram-Bot-Api-Secret-Token'), env.TELEGRAM_WEBHOOK_SECRET)) {
        return new Response(null, { status: 403 });
      }
      let update;
      try { update = await req.json(); }
      catch { return new Response(null, { status: 400 }); }
      if (!Number.isSafeInteger(update?.update_id) || update.update_id < 0) return new Response(null, { status: 400 });
      const command = getCommand(update.message);
      if (!command && !update.callback_query) return new Response(null, { status: 200 });
      const key = 'update:' + update.update_id;
      if (processing.has(key)) return new Response(null, { status: 503 });
      processing.add(key);
      try {
        const state = await kvCall(env.SUBSCRIBERS, 'get', key);
        if (busyState(state)) return new Response(null, { status: 200 });
        if (retryAt(state) > now()) return new Response(null, { status: 503 });
        if (update.callback_query) {
          await callback(update.callback_query, env);
          await saveState(env.SUBSCRIBERS, key, 'done');
        } else {
          if (state !== null && command.action !== 'summary') {
            const subscribed = await kvCall(env.SUBSCRIBERS, 'get', subscriberKey(command.id)) !== null;
            if (subscribed !== (command.action === 'start')) {
              // A later start/stop superseded this acknowledgement.
              await saveState(env.SUBSCRIBERS, key, 'done');
              return new Response(null, { status: 200 });
            }
          }
          const params = await prepareCommand(command, env, state !== null);
          const { failure } = await deliver(env, key, params, undefined, 'webhook-send-not-confirmed');
          if (failure?.kind === 'rate limited') return new Response(null, { status: 503 });
        }
        return new Response(null, { status: 200 });
      } catch (error) {
        report('webhook-action-failed', error);
        return new Response(null, { status: 503 });
      } finally { processing.delete(key); }
    },
    async scheduled(event, env) {
      if (event.cron !== CRON) return;
      const date = moscowToday(new Date(event.scheduledTime));
      if (date !== moscowToday(new Date(now()))) return;
      if (daily.has(date)) return;
      daily.add(date);
      try { await broadcast(date, env); }
      catch (error) {
        report('daily-broadcast-failed', error);
        throw new Error('GoOffice daily broadcast failed');
      } finally { daily.delete(date); }
    },
  };
}

export default createWorker();
