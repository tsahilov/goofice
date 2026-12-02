import * as planner from './planner.mjs';
import { createCloudStore } from './cloud-store.mjs';
import { MAX_MEMBERS } from './participants.mjs?v=members-20';
import { firebaseConfig } from './firebase-config.mjs';

let services;
function loadServices() {
  services ??= Promise.all([
    import('https://www.gstatic.com/firebasejs/12.4.0/firebase-app.js'),
    import('https://www.gstatic.com/firebasejs/12.4.0/firebase-firestore.js')
  ]).then(([app, api]) => {
    const name = 'community-goofice';
    const firebase = app.getApps().find(item => item.name === name) || app.initializeApp(firebaseConfig, name);
    return { api, db: api.getFirestore(firebase) };
  }).catch(error => { services = null; throw error; });
  return services;
}

let started = false;
export function startCalendar() {
  if (started) return;
  started = true;
  let generation = 0;
  let dispose = () => {};

  function stop() {
    generation += 1;
    dispose();
    dispose = () => {};
  }

  async function mount() {
    stop();
    const root = document.querySelector('[data-calendar]');
    if (!root) return;
    const token = generation;
    const note = root.querySelector('.calendar-storage-note');
    try {
      const { api, db } = await loadServices();
      if (token !== generation || !root.isConnected) return;
      let storage;
      try { storage = window.localStorage; } catch { storage = null; }
      const store = createCloudStore({ api, db, storage, planner });
      dispose = bindCalendar(root, store);
    } catch (error) {
      if (token !== generation || !root.isConnected) return;
      note.hidden = false;
      note.textContent = 'Не удалось загрузить отмечалку. Проверьте соединение и обновите страницу.';
      console.error('Calendar initialization failed', error);
    }
  }

  document.addEventListener('page:before-change', stop);
  document.addEventListener('page:change', mount);
  mount();
}

function bindCalendar(root, store) {
  const events = new AbortController();
  const options = { signal: events.signal };
  const members = root.querySelector('.calendar-members');
  const form = root.querySelector('.calendar-member-form');
  const input = form.elements.memberName;
  const error = root.querySelector('.calendar-error');
  const note = root.querySelector('.calendar-storage-note');
  const announcement = root.querySelector('.calendar-announcement');
  const buttons = [...root.querySelectorAll('.calendar-day')];
  const shortDate = new Intl.DateTimeFormat('ru-RU', {
    timeZone: planner.OFFICE_TIME_ZONE, day: '2-digit', month: 'long'
  });
  const fullDate = new Intl.DateTimeFormat('ru-RU', {
    timeZone: planner.OFFICE_TIME_ZONE, weekday: 'long', day: 'numeric', month: 'long'
  });
  let alive = true;
  let selected = store.getMember();
  let fingerprint = '';
  let pendingDate = null;
  let adding = false;
  let midnightTimer;

  function render() {
    if (!alive) return;
    const now = new Date();
    store.ensureWindow(now);
    const state = store.state;
    if (state.membersReady && selected && !store.members.some(member => member.id === selected)) {
      selected = null;
      pendingDate = null;
      store.clearMember();
    }
    const current = store.members.find(member => member.id === selected);
    if (current) root.style.setProperty('--calendar-current', current.color);
    else root.style.removeProperty('--calendar-current');

    const nextFingerprint = JSON.stringify([store.members, selected]);
    if (fingerprint !== nextFingerprint) {
      const focused = members.contains(document.activeElement) ? document.activeElement.dataset.member : null;
      const items = [...store.members].reverse().map(member => {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'calendar-member';
        button.dataset.member = member.id;
        button.textContent = member.name;
        button.setAttribute('aria-pressed', String(member.id === selected));
        return button;
      });
      members.replaceChildren(...items);
      fingerprint = nextFingerprint;
      if (focused) items.find(button => button.dataset.member === focused)?.focus({ preventScroll: true });
    }

    planner.calendarDates(now).forEach((date, index) => {
      const button = buttons[index];
      const id = planner.dateId(date);
      button.dataset.date = id;
      const time = button.querySelector('time');
      time.dateTime = id;
      time.textContent = shortDate.format(date);
      if (id === planner.dateId(now)) time.setAttribute('aria-current', 'date');
      else time.removeAttribute('aria-current');
      const closed = !planner.canEdit(id, now);
      button.classList.toggle('is-closed', closed);
      button.disabled = closed || !state.connected || store.isBusy(id);
      button.setAttribute('aria-busy', String(store.isBusy(id)));
      const marks = store.list(id);
      button.setAttribute('aria-pressed', String(Boolean(selected && marks.some(mark => mark.memberId === selected))));
      const names = marks.map(mark => {
        const member = store.members.find(person => person.id === mark.memberId);
        const name = document.createElement('span');
        name.textContent = member.name;
        if (member.id === selected) name.className = 'calendar-current';
        return name;
      });
      button.querySelector('.calendar-attendance').replaceChildren(...names);
      button.setAttribute('aria-label', `${fullDate.format(date)}. ${names.length ? names.map(name => name.textContent).join(', ') : 'Пока никто не отметился'}${closed ? '. Приём отметок закрыт' : ''}`);
    });

    input.disabled = !state.membersReady || store.members.length >= MAX_MEMBERS;
    input.readOnly = adding || state.membersSaving;
    form.setAttribute('aria-busy', String(adding || state.membersSaving));
    input.title = store.members.length >= MAX_MEMBERS ? `Уже есть ${MAX_MEMBERS} участников` : '';
    note.textContent = state.error || (state.loading ? 'Загрузка отметок…' : state.saving ? 'Сохранение отметки…' : '');
    note.hidden = !note.textContent;
    if (pendingDate && !planner.canEdit(pendingDate, now)) pendingDate = null;
    clearTimeout(midnightTimer);
    midnightTimer = setTimeout(render, planner.nextDayDelay(now));
  }

  async function mark(date) {
    const memberId = selected;
    if (!memberId) return;
    try {
      const added = await store.toggle(date, memberId);
      if (alive && added !== undefined) {
        const name = store.members.find(member => member.id === memberId)?.name || 'Участник';
        announcement.textContent = `${name}, ${date}: отметка ${added ? 'сохранена' : 'снята'}.`;
      }
    } catch {
      if (alive) announcement.textContent = 'Не удалось сохранить отметку. Повторите нажатие.';
    }
  }

  root.addEventListener('click', event => {
    const member = event.target.closest('.calendar-member');
    if (member) {
      selected = member.dataset.member;
      store.setMember(selected);
      const date = pendingDate;
      pendingDate = null;
      render();
      [...members.children].find(button => button.dataset.member === selected)?.focus({ preventScroll: true });
      announcement.textContent = `Отмечается: ${member.textContent}`;
      if (date && planner.canEdit(date)) void mark(date);
      return;
    }
    const day = event.target.closest('.calendar-day');
    if (!day || day.disabled || !planner.canEdit(day.dataset.date)) return;
    if (!selected) {
      pendingDate = day.dataset.date;
      announcement.textContent = 'Сначала выберите своё имя или впишите новое.';
      (members.querySelector('button') || input).focus({ preventScroll: true });
    } else void mark(day.dataset.date);
  }, options);

  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (adding || input.disabled || store.state.membersSaving) return;
    adding = true;
    error.hidden = true;
    input.removeAttribute('aria-invalid');
    render();
    try {
      const profile = await store.addMember(input.value);
      if (!alive) return;
      selected = profile.id;
      store.setMember(selected);
      input.value = '';
      announcement.textContent = `Добавлен участник ${profile.name}.`;
    } catch (cause) {
      if (!alive) return;
      error.hidden = false;
      error.textContent = cause.message || 'Не удалось добавить участника. Повторите попытку.';
      input.setAttribute('aria-invalid', 'true');
    } finally {
      adding = false;
      if (alive) render();
    }
  }, options);

  input.addEventListener('input', () => {
    error.hidden = true;
    input.removeAttribute('aria-invalid');
  }, options);
  root.addEventListener('keydown', event => {
    if (event.key === 'Escape') pendingDate = null;
  }, options);
  window.addEventListener('focus', render, options);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) render();
  }, options);
  const unsubscribe = store.subscribe(render);
  render();

  return () => {
    alive = false;
    clearTimeout(midnightTimer);
    events.abort();
    unsubscribe();
    store.destroy();
  };
}
