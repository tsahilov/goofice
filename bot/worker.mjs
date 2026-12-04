  const SITE = 'https://covtorking.ru/otmechalka/';
  const COMMUNITY_SITE = 'https://covtorking.ru/';
  const PROJECT = 'gooffice-5f6c0';
  const OAUTH = 'https://oauth2.googleapis.com/token';
  const CRON = '0 17 * * *';
  const GROUP_USERNAME = 'goofficewow';
  const REFRESH = 'gooffice:refresh';
  // Attendance uses the site's registry and marks; Telegram bindings stay private.
  const BOT_LINK = 'https://t.me/gooffice_updates_bot?start=mark';
  const PROFILE_ID = /^(?:alan|denis|anya|dasha|p_[0-9a-f]{32})$/;
  const MEMBER_COLORS = ['#ff39b6', '#ff791a', '#20c6a6', '#2400ff',
    '#b46bce', '#377eb8', '#b07a13', '#159c97', '#d44b55', '#718c31', '#5861a5', '#9b604d',
    '#a32068', '#006852', '#82272d', '#856000', '#6840ac', '#087fa2', '#4d611b', '#45566a'];
  const freshToken = () => crypto.randomUUID().replaceAll('-', '').slice(0, 16);
  const chunkRows = (items, width) => Array.from({ length: Math.ceil(items.length / width) },
    (_, i) => items.slice(i * width, (i + 1) * width));
  const documentRoot = 'projects/' + PROJECT + '/databases/(default)/documents';
  const documentName = path => documentRoot + path;
  const condition = doc => doc ? { updateTime: doc.updateTime } : { exists: false };
  function fieldValue(value) {
    if (typeof value === 'string') return { stringValue: value };
    if (typeof value === 'boolean') return { booleanValue: value };
    if (Number.isSafeInteger(value)) return { integerValue: String(value) };
    if (Array.isArray(value)) return { arrayValue: { values: value.map(fieldValue) } };
    if (value && typeof value === 'object') return { mapValue: { fields: fieldsFor(value) } };
    throw new Error('Unsupported document value');
  }
  const fieldsFor = value => Object.fromEntries(Object.entries(value).map(([key, item]) => [key, fieldValue(item)]));
  function fromField(value) {
    if ('stringValue' in value) return value.stringValue;
    if ('booleanValue' in value) return value.booleanValue;
    if ('integerValue' in value) return Number(value.integerValue);
    if ('arrayValue' in value) return (value.arrayValue.values ?? []).map(fromField);
    if ('mapValue' in value) return dataFor(value.mapValue.fields ?? {});
    throw new Error('Unsupported stored value');
  }
  const dataFor = fields => Object.fromEntries(Object.entries(fields ?? {}).map(([key, value]) => [key, fromField(value)]));
  const userWrite = (id, data, previous) => ({
    update: { name: documentName('/telegramUsers/' + id), fields: fieldsFor(data) },
    currentDocument: condition(previous),
  });
  class AttendanceError extends Error {}
  class WriteConflict extends Error {}
  export function attendanceDates(now) {
    const today = moscowToday(now);
    return weekDates(now).filter(date => date > today);
  }

  const summaryButtons = id => ({ inline_keyboard: [[
    { text: 'Обновить сводку', callback_data: REFRESH },
    { text: 'Отметиться', ...(Number(id) > 0 ? { callback_data: 'att:open' } : { url: BOT_LINK }) },
  ]] });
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

  export function formatSummary(days, today, note = '') {
    const heading = 'Дизайнеры планируют походы в офис';
    const tail = '\n\nНовый крутой лендос про наше комьюнити — ';
    const clean = name => name.replace(/[\u0000-\u001F\u007F\u202A-\u202E\u2066-\u2069]/g, ' ').trim();
    const short = (value, max) => {
      const chars = Array.from(value);
      return chars.length > max ? chars.slice(0, max - 1).join('') + '…' : value;
    };
    const blocks = days.map(({ date, names }) => {
      const day = new Date(date + 'T00:00:00Z');
      const distance = today ? (Date.parse(date + 'T00:00:00Z') - Date.parse(today + 'T00:00:00Z')) / 86400000 : -1;
      const relative = ['сегодня', 'завтра', 'послезавтра'][distance];
      const label = relative ? `${WEEKDAY.format(day)}, ${relative}` : LABEL.format(day);
      return { title: `${label} (${names.length || '-'})`, names: names.map(clean) };
    });
    const render = (max, html) => {
      const encode = html ? escapeHtml : text => text;
      const bold = text => html ? `<b>${encode(text)}</b>` : text;
      const site = html ? `<a href="${COMMUNITY_SITE}">${COMMUNITY_SITE}</a>` : COMMUNITY_SITE;
      return bold(heading) + '\n\n' + blocks.map(({ title, names }) =>
        bold(title) + (names.length ? '\n' + names.map(name => encode(short(name, max))).join(', ') : '')
      ).join('\n\n') + encode(tail) + site + encode(note);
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
        if (confirmed && code === 400 && method === 'editMessageText' &&
            /message to edit not found|message can(?:not|'t) be edited|message_id_invalid/i.test(body?.description ?? '')) {
          throw new TelegramError('message missing', 0, { reason: 'telegram_message_unavailable', httpStatus: 400 });
        }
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

    // One editable summary per chat. KV stores only the Telegram message ID.
    const summaryMessages = new Map();
    const validMessageId = value => Number.isSafeInteger(Number(value)) && Number(value) > 0;
    async function summaryTarget(env, id, preferred) {
      if (summaryMessages.has(id)) return summaryMessages.get(id);
      const stored = await kvCall(env.SUBSCRIBERS, 'get', 'summary-message:' + id);
      if (validMessageId(stored)) {
        summaryMessages.set(id, Number(stored));
        return Number(stored);
      }
      return validMessageId(preferred) ? Number(preferred) : null;
    }
    async function rememberSummary(env, id, messageId) {
      if (!validMessageId(messageId) || summaryMessages.get(id) === Number(messageId)) return;
      summaryMessages.set(id, Number(messageId));
      try { await kvCall(env.SUBSCRIBERS, 'put', 'summary-message:' + id, String(messageId)); }
      catch (error) { report('summary-anchor-write-failed', error); }
    }
    async function publishSummary(env, id, params, preferred, retryBudget) {
      let messageId = await summaryTarget(env, id, preferred);
      if (messageId) {
        try {
          await telegram(env, 'editMessageText', { chat_id: id, message_id: messageId, ...params }, retryBudget);
          await rememberSummary(env, id, messageId);
          return messageId;
        } catch (error) {
          // Never send a duplicate after a timeout, rate limit, or an ambiguous edit.
          if (error.kind !== 'message missing') throw error;
          summaryMessages.delete(id);
        }
      }
      const sent = await telegram(env, 'sendMessage', { chat_id: id, ...params }, retryBudget);
      if (validMessageId(sent?.message_id)) {
        await rememberSummary(env, id, sent.message_id);
        return sent.message_id;
      }
      report('summary-anchor-missing', new Error('Missing message ID'));
      return null;
    }

    // Common read/write transport. Commit preconditions protect concurrent updates.
    /**
     * @param {any} env
     * @param {string} path
     * @param {{ method?: string, body?: object, missing?: boolean }} [options]
     */
    async function firestoreRequest(env, path, { method = 'GET', body, missing = false } = {}) {
      if (env.FIREBASE_PROJECT_ID !== PROJECT) throw new Error('Invalid Firebase project');
      let token = await accessToken(env);
      const run = () => json('https://firestore.googleapis.com/v1/' + documentRoot + path, {
        method,
        headers: { Authorization: 'Bearer ' + token, ...(body ? { 'Content-Type': 'application/json' } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}),
      }, 'Firestore');
      let result = await run();
      if (result.status === 401) {
        if (tokenEntry?.token === token) tokenEntry = undefined;
        token = await accessToken(env);
        result = await run();
      }
      if (missing && result.status === 404 && result.body?.error?.status === 'NOT_FOUND') return null;
      if ([409, 412].includes(result.status) ||
          ['ABORTED', 'FAILED_PRECONDITION', 'ALREADY_EXISTS'].includes(result.body?.error?.status)) throw new WriteConflict();
      if (transientStatus(result.status)) throw new TemporaryReadError('Firestore temporarily unavailable');
      if (!result.ok) throw new DiagnosticError({
        reason: result.status === 403 ? 'firestore_permission_denied' : 'firestore_request_failed',
        httpStatus: result.status,
      });
      return result.body;
    }

    const readUser = (env, id) => firestoreRequest(env, '/telegramUsers/' + id, { missing: true });
    const commit = (env, writes) => firestoreRequest(env, ':commit', { method: 'POST', body: { writes } });
    const button = (token, text, action) => ({ text, callback_data: 'att:' + token + ':' + action });
    const enabled = env => env.ATTENDANCE_ENABLED === 'true';
    const fallback = () => ({ text: 'Отмечалка в боте пока отключена. Можно отметиться на сайте.',
      reply_markup: { inline_keyboard: [[{ text: 'Открыть отмечалку', url: SITE }]] } });

    async function registryForAttendance(env) {
      const doc = await firestoreRequest(env, '/team/registry');
      const data = dataFor(doc.fields);
      if (!doc.updateTime || data.version !== 1 || !Array.isArray(data.order) || data.order.length > 20 ||
          !data.profiles || !data.names || !data.colors || !data.usedIds ||
          new Set(data.order).size !== data.order.length) throw new Error('Invalid registry');
      for (const id of data.order) {
        const profile = data.profiles[id];
        if (!PROFILE_ID.test(id) || profile?.id !== id || typeof profile.name !== 'string' ||
            !profile.name.trim() || profile.name.length > 24 ||
            !/^#[0-9a-f]{6}$/i.test(profile.color ?? '')) throw new Error('Invalid profile');
      }
      return { doc, data };
    }

    async function marksForAttendance(env, dates, memberId) {
      const names = dates.map(date => documentName('/days/' + date + '/marks/' + memberId));
      const rows = await firestoreRequest(env, ':batchGet', { method: 'POST', body: { documents: names } });
      if (!Array.isArray(rows)) throw new Error('Invalid marks response');
      const found = new Map(), seen = new Set();
      for (const row of rows) {
        const name = row.found?.name ?? row.missing;
        if (!names.includes(name) || seen.has(name)) throw new Error('Invalid mark response');
        seen.add(name);
        if (row.found) {
          if (row.found.fields?.memberId?.stringValue !== memberId || !row.found.updateTime ||
              !row.found.fields?.createdAt?.timestampValue) throw new Error('Invalid mark');
          found.set(name, row.found);
        }
      }
      if (seen.size !== names.length) throw new Error('Incomplete marks response');
      return found;
    }

    // The text always stays a summary; only the contextual keyboard changes.
    async function attendanceView(env, id, mode = 'open', notice = '') {
      for (let attempt = 0; attempt < 3; attempt++) {
        const previous = await readUser(env, id);
        const old = previous ? dataFor(previous.fields) : {};
        const { data: registry } = await registryForAttendance(env);
        const token = freshToken();
        let next = { memberId: old.memberId ?? '', token, stage: 'pick' };
        let text, rows;
        const member = registry.profiles[old.memberId];
        const heading = 'Отмечается: ' + (member?.name ?? 'имя пока не выбрано');
        if (mode === 'name') {
          next = { ...next, stage: 'name', menuMessageId: old.menuMessageId ?? 0 };
          text = heading + '\n\n' + (notice ? notice + '\n' : '') + 'Напиши своё имя одним сообщением.';
          rows = [[button(token, 'Назад к списку', 'change')]];
        } else if (mode === 'pick' || !member) {
          const choices = [...registry.order].reverse();
          next.choices = choices;
          text = heading + '\n\nВыбери своё имя или добавь себя.';
          rows = chunkRows(choices.map((key, index) => button(token, registry.profiles[key].name, 'pick:' + index)), 2);
          rows.push([button(token, 'Добавить себя', 'add')]);
        } else {
          const dates = attendanceDates(new Date(now()));
          const marks = await marksForAttendance(env, dates, member.id);
          next = { memberId: member.id, token, stage: 'calendar', dates };
          text = heading + '\n\nПовторное нажатие снимает отметку.';
          rows = chunkRows(dates.map((date, index) => {
            const label = LABEL.format(new Date(date + 'T00:00:00Z'));
            const marked = marks.has(documentName('/days/' + date + '/marks/' + member.id));
            return button(token, (marked ? '✅ ' : '') + label, 'set:' + index + ':' + (marked ? '0' : '1'));
          }), 2);
          rows.push([button(token, 'Сменить имя', 'change')]);
        }
        const textSummary = await summary(env, '\n\n' + text);
        try {
          await commit(env, [userWrite(id, next, previous)]);
          return { ...paramsFor(textSummary, id), reply_markup: {
            inline_keyboard: [...rows, [{ text: 'Главное меню', callback_data: 'att:home' }]],
          } };
        } catch (error) {
          if (!(error instanceof WriteConflict) || attempt === 2) throw error;
        }
      }
    }

    async function updateAttendanceMessage(env, id, messageId, params) {
      try { await publishSummary(env, id, params, messageId); }
      catch (error) {
        report('attendance-screen-update-failed', error);
        throw new AttendanceError('Изменение обработано, но сводка не обновилась. Нажми «Обновить сводку».');
      }
    }

    async function showAttendance(env, id, messageId, mode = 'open', notice = '') {
      const params = enabled(env) ? await attendanceView(env, id, mode, notice)
        : paramsFor(await summary(env, '\n\n' + fallback().text), id);
      await updateAttendanceMessage(env, id, messageId, params);
    }

    function newProfile(registry, rawName) {
      // Match the site's alphabet, length, palette, and append-only registry schema.
      const name = rawName.trim().replace(/ +/g, ' ');
      if (!name || name.length > 24 ||
          !/^[A-Za-zА-Яа-яЁё](?:[A-Za-zА-Яа-яЁё -]{0,22}[A-Za-zА-Яа-яЁё])?$/.test(name)) {
        throw new AttendanceError('Имя — до 24 символов. Используй русские или латинские буквы, пробелы и дефисы.');
      }
      const nameKey = name.toLowerCase();
      const duplicate = Object.entries(registry.names).find(([key]) => key.trim().replace(/ +/g, ' ') === nameKey)?.[1];
      if (duplicate) return { existing: duplicate };
      if (registry.order.length >= 20) throw new AttendanceError('Уже есть 20 участников. Выбери существующее имя.');
      const usedColors = new Set(Object.keys(registry.colors).map(color => color.toLowerCase()));
      const available = MEMBER_COLORS.filter(color => !usedColors.has(color));
      if (!available.length) throw new AttendanceError('Свободные цвета закончились. Напиши Алану.');
      const color = available[Math.floor(Math.random() * available.length)];
      let id;
      do { id = 'p_' + crypto.randomUUID().replaceAll('-', ''); } while (Object.hasOwn(registry.usedIds, id));
      return { profile: { id, name, nameKey, color } };
    }

    function profileRegistration(doc, registry, result) {
      if (result.existing) return { memberId: result.existing, writes: [] };
      const profile = result.profile;
      const updated = { ...registry,
        profiles: { ...registry.profiles, [profile.id]: profile },
        names: { ...registry.names, [profile.nameKey]: profile.id },
        colors: { ...registry.colors, [profile.color]: profile.id },
        usedIds: { ...registry.usedIds, [profile.id]: true },
        order: [...registry.order, profile.id] };
      return { memberId: profile.id, writes: [{
        update: { name: doc.name, fields: fieldsFor(updated) }, currentDocument: condition(doc),
      }] };
    }

    async function addNameInput(env, message) {
      const id = chatId(message.chat);
      const previous = await readUser(env, id);
      const state = previous ? dataFor(previous.fields) : {};
      if (state.stage !== 'name') return;
      const { doc, data: registry } = await registryForAttendance(env);
      let registration;
      try { registration = profileRegistration(doc, registry, newProfile(registry, message.text)); }
      catch (error) {
        if (!(error instanceof AttendanceError)) throw error;
        await showAttendance(env, id, state.menuMessageId || null, 'name', error.message);
        return;
      }
      const next = { memberId: registration.memberId, token: freshToken(), stage: 'bound' };
      await commit(env, [...registration.writes, userWrite(id, next, previous)]);
      // Refresh the same summary and show the new participant's date buttons.
      await showAttendance(env, id, state.menuMessageId || null);
    }

    async function attendanceCallback(update, env) {
      const id = chatId(update.message?.chat);
      const messageId = update.message?.message_id;
      const actor = update.from;
      if (!id || update.message?.chat?.type !== 'private' || String(actor?.id) !== id ||
          actor.is_bot || !Number.isSafeInteger(messageId) || messageId <= 0) return;
      const answer = text => telegram(env, 'answerCallbackQuery', { callback_query_id: update.id, text })
        .catch(error => report('callback-answer-failed', error));
      const work = async () => {
        if (update.data === 'att:home') {
          if (enabled(env)) {
            const previous = await readUser(env, id);
            if (previous) {
              const state = dataFor(previous.fields);
              await commit(env, [userWrite(id, {
                memberId: state.memberId ?? '', token: freshToken(), stage: 'home',
              }, previous)]);
            }
          }
          await publishSummary(env, id, paramsFor(await summary(env), id), messageId);
          return 'Главное меню.';
        }
        if (!enabled(env)) { await showAttendance(env, id, messageId); return 'Открой сайт по ссылке.'; }
        if (update.data === 'att:open') { await showAttendance(env, id, messageId, 'pick'); return 'Готово.'; }
        const match = /^att:([0-9a-f]{16}):(pick:\d{1,2}|set:\d{1,2}:[01]|add|confirm|change|refresh|today)$/.exec(update.data);
        if (!match) return 'Кнопка недоступна.';
        const previous = await readUser(env, id);
        const state = previous ? dataFor(previous.fields) : {};
        if (state.token !== match[1]) return 'Это старые кнопки. Открой актуальные командой /mark.';
        const action = match[2];
        if (action === 'today') {
          if (state.dates?.[0] !== moscowToday(new Date(now()))) await showAttendance(env, id, messageId);
          return 'Сегодняшний день закрыт для отметок.';
        }
        if (action === 'refresh' || action === 'change') {
          await showAttendance(env, id, messageId, action === 'change' ? 'pick' : 'open');
          return 'Готово.';
        }
        const { doc: registryDoc, data: registry } = await registryForAttendance(env);
        const token = freshToken();
        let next = { ...state, token };
        let writes = [], params;
        if (action.startsWith('pick:') && state.stage === 'pick') {
          const chosen = state.choices?.[Number(action.split(':')[1])];
          if (!PROFILE_ID.test(chosen ?? '') || !registry.profiles[chosen]) throw new AttendanceError('Участник не найден. Отправь /mark.');
          next = { memberId: chosen, token, stage: 'bound' };
        } else if (action === 'add' && state.stage === 'pick') {
          next = { memberId: state.memberId ?? '', token, stage: 'name', menuMessageId: messageId };
          params = 'name';
        } else if (action === 'confirm' && ['confirm', 'confirmNew'].includes(state.stage)) {
          // Accept buttons sent by the previous deployed version without emitting new confirmations.
          const registration = state.stage === 'confirmNew'
            ? profileRegistration(registryDoc, registry, newProfile(registry, state.candidateName))
            : { memberId: state.candidateId, writes: [] };
          if (!PROFILE_ID.test(registration.memberId ?? '') ||
              (state.stage === 'confirm' && !registry.profiles[registration.memberId])) {
            throw new AttendanceError('Участник не найден. Отправь /mark.');
          }
          writes.push(...registration.writes);
          next = { memberId: registration.memberId, token, stage: 'bound' };
        } else if (action.startsWith('set:') && state.stage === 'calendar') {
          const [, index, desired] = action.split(':');
          const date = state.dates?.[Number(index)];
          const dates = attendanceDates(new Date(now()));
          if (!date || date <= moscowToday(new Date(now())) || !dates.includes(date)) {
            await showAttendance(env, id, messageId);
            return 'Дата закрыта или устарела. Календарь обновлён.';
          }
          if (!PROFILE_ID.test(state.memberId ?? '') || !registry.profiles[state.memberId]) {
            throw new AttendanceError('Выбери участника заново: /name.');
          }
          const path = '/days/' + date + '/marks/' + state.memberId;
          const mark = await firestoreRequest(env, path, { missing: true });
          if (mark && mark.fields?.memberId?.stringValue !== state.memberId) throw new Error('Invalid mark owner');
          if (desired === '1' && !mark) {
            writes.push({ update: { name: documentName(path), fields: {
              memberId: { stringValue: state.memberId }, dayStart: { timestampValue: date + 'T00:00:00Z' } } },
              updateTransforms: [{ fieldPath: 'createdAt', setToServerValue: 'REQUEST_TIME' }],
              currentDocument: { exists: false } });
          } else if (desired === '0' && mark) {
            writes.push({ delete: documentName(path), currentDocument: condition(mark) });
          }
          if (date <= moscowToday(new Date(now()))) throw new AttendanceError('Сегодняшний день уже закрыт. Отправь /mark.');
          next = { memberId: state.memberId, token, stage: 'bound' };
        } else { throw new AttendanceError('Кнопка устарела. Отправь /mark.'); }
        // Claiming the keyboard and changing the mark/registry is one atomic commit.
        writes.push(userWrite(id, next, previous));
        await commit(env, writes);
        await showAttendance(env, id, messageId, params === 'name' ? 'name' : 'open');
        return 'Сохранено.';
      };
      let timer;
      const operation = work().catch(async error => {
        report('attendance-action-failed', error);
        const text = error instanceof AttendanceError ? error.message :
          error instanceof WriteConflict ? 'Календарь изменился. Отправь /mark и повтори действие.' :
          'Не удалось подтвердить результат. Отправь /mark: бот перечитает сохранённые отметки.';
        return text;
      });
      try {
        await answer(await Promise.race([operation, new Promise(resolve => {
          timer = setTimeout(() => resolve('Обрабатываю…'), 1800);
        })]));
        await operation;
      } finally { clearTimeout(timer); }
    }

    async function summary(env, note = '') {
      if (env.FIREBASE_PROJECT_ID !== PROJECT) throw new Error('Invalid Firebase project');
      const dates = weekDates(new Date(now()));
      const root = `projects/${PROJECT}/databases/(default)/documents`;
      const firestore = (path, query) => firestoreRequest(env, path,
        query ? { method: "POST", body: { structuredQuery: query } } : {});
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
      if (!names.size) return formatSummary(dates.map(date => ({ date, names: [] })), moscowToday(new Date(now())), note);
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
      return formatSummary(days, moscowToday(new Date(now())), note);
    }

    const paramsFor = (text, id) => ({ text, parse_mode: 'HTML', reply_markup: summaryButtons(id), link_preview_options: { is_disabled: true } });
    function getCommand(message) {
      const id = chatId(message?.chat);
      if (!id || typeof message.text !== 'string') return;
      const action = /^\/(start|stop|summary|mark|name)(?:@gooffice_updates_bot)?(?:\s|$)/i.exec(message.text)?.[1]?.toLowerCase();
      if (action) return {
        id, action, group: isCommunityGroup(message.chat),
        actor: message.from, payload: message.text.trim().split(/\s+/)[1],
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

    async function summaryMessage(env, id) {
      try { return { chat_id: id, ...paramsFor(await summary(env), id), _summary: true }; }
      catch (error) {
        report('summary-read-failed', error);
        if (error instanceof TemporaryReadError) throw error;
        return { chat_id: id, text: 'Не удалось прочитать отметки. Попробуйте /summary чуть позже.' };
      }
    }

    async function prepareCommand(command, env, alreadyApplied) {
      const { id, action, group } = command;
      if (group && ['start', 'stop'].includes(action) && !await canManageGroup(command, env)) {
        return { chat_id: id, text: 'Включать и выключать сводку для чата может только его администратор.' };
      }
      if (action === 'mark' || action === 'name') return summaryMessage(env, id);
      if (action === 'start') {
        if (!alreadyApplied && await kvCall(env.SUBSCRIBERS, 'get', subscriberKey(id)) === null) {
          await kvCall(env.SUBSCRIBERS, 'put', subscriberKey(id), '1');
        }
        return summaryMessage(env, id);
      } else if (action === 'stop') {
        if (!alreadyApplied) await kvCall(env.SUBSCRIBERS, 'delete', subscriberKey(id));
        return { chat_id: id, text: group
          ? 'Ежедневная сводка для чата отключена. Включить снова: /start@gooffice_updates_bot. Личные подписки участников сохранены.'
          : 'Вы отписались от ежедневной сводки. Подписаться снова можно через /start.' };
      } else {
        return summaryMessage(env, id);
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
      try {
        const { _summary, ...messageParams } = params;
        if (_summary) await publishSummary(env, String(params.chat_id), messageParams, undefined, budget);
        else await telegram(env, 'sendMessage', messageParams, budget);
      }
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
      if (typeof update.data === 'string' && update.data.startsWith('att:')) {
        await attendanceCallback(update, env);
        return;
      }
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
          const menuOpen = Number(id) > 0 && enabled(env) &&
            update.message.reply_markup?.inline_keyboard?.some(row =>
              row.some(item => /^att:[0-9a-f]{16}:/.test(item.callback_data ?? '')));
          if (menuOpen) {
            const user = await readUser(env, id);
            const stage = user ? dataFor(user.fields).stage : '';
            await showAttendance(env, id, messageId, stage === 'pick' ? 'pick' : stage === 'name' ? 'name' : 'open');
          } else {
            await publishSummary(env, id, paramsFor(await summary(env), id), messageId);
          }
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
            const { failure } = await deliver(env, keys[i], { chat_id: ids[i], ...paramsFor(text, ids[i]), _summary: true }, 30000, 'daily-send-not-confirmed');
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
        const message = update.message;
        const privateMessage = message?.chat?.type === 'private' && chatId(message.chat) &&
          String(message.from?.id) === chatId(message.chat) && !message.from?.is_bot;
        const attendanceCommand = privateMessage && command &&
          (['mark', 'name'].includes(command.action) || (command.action === 'start' && command.payload === 'mark'));
        const nameInput = privateMessage && !command && typeof message.text === 'string' &&
          !message.text.startsWith('/') && message.text.length <= 4096 && enabled(env);
        if (!command && !update.callback_query && !nameInput) return new Response(null, { status: 200 });
        const key = 'update:' + update.update_id;
        if (processing.has(key)) return new Response(null, { status: 503 });
        processing.add(key);
        try {
          const state = await kvCall(env.SUBSCRIBERS, 'get', key);
          if (busyState(state)) return new Response(null, { status: 200 });
          if (retryAt(state) > now()) return new Response(null, { status: 503 });
          if (attendanceCommand || nameInput) {
            // Firestore, not eventually-consistent KV, guards attendance mutations.
            try {
            if (attendanceCommand) {
              if (command.action === 'start' && await kvCall(env.SUBSCRIBERS, 'get', subscriberKey(command.id)) === null) {
                await kvCall(env.SUBSCRIBERS, 'put', subscriberKey(command.id), '1');
              }
              await showAttendance(env, command.id, null, 'pick');
            }
              else await addNameInput(env, message);
            } catch (error) {
              report('attendance-command-failed', error);
              await telegram(env, 'sendMessage', { chat_id: chatId(message.chat),
                text: error instanceof AttendanceError ? error.message :
                  'Не удалось открыть отмечалку. Попробуй /mark ещё раз.' });
            }
            await saveState(env.SUBSCRIBERS, key, 'done');
          } else if (update.callback_query) {
            await callback(update.callback_query, env);
            await saveState(env.SUBSCRIBERS, key, 'done');
          } else {
            if (state !== null && ['start', 'stop'].includes(command.action)) {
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
