const main = document.querySelector('#main');
const feedback = document.querySelector('#feedback');
const demo = document.body.dataset.demo === 'true';
const demoAccount = demo ? sessionStorage.getItem('sient-account') || 'candidate' : null;
const state = {
  filter: 'all', session: null, catalog: null, desk: null, templates: null, application: null, route: '',
  inbox: { status: 'all', target: 'all' }, draftLogo: null,
};
let telegram;
let toastTimer;
let visit = 0;
let templateRequest = false;

const escape = value => String(value ?? '').replace(/[&<>"']/g, character => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
})[character]);
const icon = name => '<i class="icon ' + name + '" aria-hidden="true"></i>';
const project = key => state.catalog.projects.find(item => item.key === key);
const job = slug => state.catalog.jobs.find(item => item.slug === slug);
const deskProject = key => state.desk?.projects.find(item => item.key === key) || project(key);
const back = (url, label) => '<a class="back" href="' + url + '">' + icon('arrow') + escape(label) + '</a>';
const button = (href, label, variant = '') => '<a class="btn ' + variant + '" href="' + escape(href) + '">' + escape(label) + '</a>';
const isAdmin = () => state.session.user?.role === 'admin';
const hasDesk = () => ['admin', 'employer'].includes(state.session.user?.role);
const nowSeconds = () => Math.floor(Date.now() / 1000);
const date = timestamp => {
  const value = new Date(timestamp * 1000);
  const text = new Intl.DateTimeFormat('ru-RU', { day: 'numeric', month: 'long' }).format(value);
  return value.getFullYear() === new Date().getFullYear() ? text : text + ' ' + value.getFullYear();
};
const shortDate = timestamp => new Intl.DateTimeFormat('ru-RU', { day: 'numeric', month: 'short' }).format(new Date(timestamp * 1000)).replace('.', '');
const daysLeft = expires => Math.ceil((expires - nowSeconds()) / 86400);
const number = value => new Intl.NumberFormat('ru-RU').format(value);

function plural(count, forms) {
  const n = Math.abs(count) % 100;
  const last = n % 10;
  if (n > 10 && n < 20) return forms[2];
  if (last === 1) return forms[0];
  if (last >= 2 && last <= 4) return forms[1];
  return forms[2];
}
const count = (n, forms) => number(n) + ' ' + plural(n, forms);
const VACANCIES = ['вакансия', 'вакансии', 'вакансий'];
const ANSWERS = ['анкета', 'анкеты', 'анкет'];
const DAYS = ['день', 'дня', 'дней'];

async function api(path, options = {}) {
  const headers = { accept: 'application/json' };
  if (telegram?.initData) headers['x-telegram-init-data'] = telegram.initData;
  if (demo) headers['x-demo-user'] = demoAccount;
  if (options.body) headers['content-type'] = 'application/json';
  const response = await fetch('/api' + path, {
    headers, method: options.method || 'GET', body: options.body && JSON.stringify(options.body),
  });
  const data = await response.json();
  if (!response.ok) {
    const error = new Error(data.error || 'Не удалось выполнить запрос.');
    error.status = response.status;
    throw error;
  }
  return data;
}

async function loadTelegram() {
  if (demo) return;
  if (!window.Telegram?.WebApp) {
    await new Promise(resolve => {
      const script = document.createElement('script');
      script.src = 'https://telegram.org/js/telegram-web-app.js';
      script.onload = script.onerror = resolve;
      document.head.append(script);
    });
  }
  telegram = window.Telegram?.WebApp;
  telegram?.ready();
  if (telegram?.initData) {
    telegram.expand();
    if (telegram.isVersionAtLeast?.('6.1')) {
      telegram.setHeaderColor?.('#0e0f13');
      telegram.setBackgroundColor?.('#0e0f13');
      telegram.BackButton?.onClick(() => history.back());
    }
  }
}

function toast(message) {
  clearTimeout(toastTimer);
  feedback.textContent = message;
  toastTimer = setTimeout(() => { feedback.textContent = ''; }, 4400);
}

function confirmAction(message) {
  if (telegram?.showConfirm && telegram.isVersionAtLeast?.('6.2')) {
    return new Promise(resolve => telegram.showConfirm(message, resolve));
  }
  return Promise.resolve(window.confirm(message));
}

function setError(form, message) {
  const element = form.querySelector('.field-error');
  if (element) element.textContent = message;
}

function report(error) {
  return error instanceof TypeError ? 'Не удалось подключиться. Попробуйте ещё раз.' : error.message;
}

async function withForm(form, operation) {
  if (form.dataset.busy) return;
  const buttons = [...form.querySelectorAll('button')].filter(control => !control.disabled);
  form.dataset.busy = 'true';
  buttons.forEach(control => { control.disabled = true; });
  setError(form, '');
  try {
    await operation();
  } catch (error) {
    setError(form, report(error));
  } finally {
    delete form.dataset.busy;
    buttons.forEach(control => { control.disabled = false; });
  }
}

// CSP запрещает атрибут style, поэтому цвета и размеры ставим через CSSOM после отрисовки.
function paint() {
  main.querySelectorAll('[data-color]').forEach(element => {
    const color = element.dataset.color;
    element.style.setProperty('--tile', color);
    const [r, g, b] = [1, 3, 5].map(index => parseInt(color.slice(index, index + 2), 16));
    element.style.setProperty('--tile-ink', (r * 299 + g * 587 + b * 114) / 1000 > 150 ? '#14151a' : '#f4f5f9');
  });
  main.querySelectorAll('[data-size]').forEach(element => element.style.setProperty('--size', element.dataset.size));
}

function render(html) {
  main.innerHTML = html;
  paint();
}

function logoTile(item, size = '') {
  if (!item) return '';
  if (item.logo) return '<span class="tile ' + size + '"><img src="' + escape(item.logo) + '" alt="" loading="lazy"></span>';
  return '<span class="tile letter ' + size + '" data-color="' + escape(item.color || '#2a2d38') + '">' + escape((item.name || '?').trim()[0]) + '</span>';
}

function markNavigation(route) {
  const scope = route.split('/')[0];
  const top = ['employer', 'desk'].includes(scope) ? 'employer' : ['application', 'projects'].includes(scope) ? scope : 'catalog';
  document.querySelectorAll('[data-nav]').forEach(link => {
    if (link.dataset.nav === top) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  });
  const employerLink = document.querySelector('[data-nav="employer"]');
  employerLink.href = hasDesk() ? '#desk' : '#employer';
  document.querySelector('#nav-employer').textContent = hasDesk() ? 'Кабинет' : 'Работодателям';
  document.querySelector('#header-alert').setAttribute('aria-pressed', Boolean(state.session.user?.subscribed));
  const nested = route.includes('/') || ['notifications'].includes(route);
  if (telegram?.BackButton) nested ? telegram.BackButton.show() : telegram.BackButton.hide();
}

function identityNotice(text) {
  if (state.session.user) return '';
  const open = state.session.appUrl ? button(state.session.appUrl, 'Открыть в Telegram', 'ghost') : '';
  return '<div class="panel notice"><p>' + escape(text) + '</p>' + open + '</div>';
}

/* Каталог */

function projectLine(item) {
  return '<div class="project-line">' + logoTile(item, 'sm') + '<div><strong>' + escape(item.name) + '</strong>' +
    (item.site ? '<span>' + escape(item.site) + '</span>' : '') + '</div></div>';
}

function vacancyCard(item) {
  return '<article class="vacancy">' + projectLine(project(item.project)) +
    '<h3><a href="#job/' + item.slug + '">' + escape(item.title) + '</a></h3><p>' + escape(item.summary) + '</p>' +
    '<div class="vacancy-foot"><span class="pay">' + escape(item.pay) + '</span>' +
    '<div class="row-actions">' + button('#job/' + item.slug, 'Подробнее', 'ghost') + button('#application/' + item.slug, 'Откликнуться', 'primary') +
    '</div></div></article>';
}

function proposalCard(item) {
  return '<article class="vacancy proposal">' + projectLine(item) +
    '<h3>Сотрудничество с проектом</h3><p>' + escape(item.cooperation || item.overview) + '</p>' +
    '<div class="vacancy-foot"><span class="pay quiet">Условия обсуждаются</span>' +
    '<div class="row-actions">' + button('#application/project-' + item.key, 'Предложить', 'ghost') + '</div></div></article>';
}

function namesList(items) {
  const names = items.map(item => item.name);
  return names.length > 1 ? names.slice(0, -1).join(', ') + ' и ' + names.at(-1) : names[0] || '';
}

function renderCatalog(focusFilter = false) {
  const { filter, catalog, session } = state;
  const filters = [{ key: 'all', name: 'Все' }, ...catalog.projects];
  const visible = catalog.jobs.filter(item => filter === 'all' || item.project === filter);
  const cards = visible.map(vacancyCard);
  catalog.projects
    .filter(item => (filter === 'all' || filter === item.key) && !catalog.jobs.some(entry => entry.project === item.key))
    .forEach(item => cards.push(proposalCard(item)));
  const subscribed = session.user?.subscribed;
  render(`
    <section class="intro" aria-labelledby="hero-title">
      <div class="intro-copy">
        <p class="eyebrow"><i class="px"></i>Удалённая работа</p>
        <h1 id="hero-title">${catalog.projects.length > 0 && catalog.projects.length <= 3 ? 'Ищем менеджеров в ' + escape(namesList(catalog.projects)) : 'Ищем менеджеров в наши проекты'}</h1>
        <p class="lead">Помогай нашим проектам находить клиентов. Выбери вакансию или предложи свою роль.</p>
        <div class="actions">${button('#application', 'Заполнить анкету', 'primary large')}${button('#projects', 'О проектах', 'ghost large')}</div>
      </div>
      <nav class="project-strip" aria-label="Проекты">
        ${catalog.projects.map(item => {
          const open = catalog.jobs.filter(entry => entry.project === item.key).length;
          return `<a class="project-pick" href="#projects/${item.key}">${logoTile(item, 'lg')}
            <span class="pick-text"><strong>${escape(item.name)}</strong><small>${escape(item.description)}</small></span>
            <span class="pick-meta">${open ? count(open, VACANCIES) : 'Ждём идеи'}</span></a>`;
        }).join('')}
      </nav>
    </section>
    <ul class="conditions" aria-label="Условия работы">
      <li><i class="px"></i>Свободный график</li>
      <li><i class="px"></i>Без вложений</li>
      <li><i class="px"></i>Можно совмещать с учёбой или работой</li>
    </ul>
    <section class="catalog" aria-labelledby="catalog-title">
      <div class="section-head">
        <h2 id="catalog-title">Вакансии <span class="count">${catalog.jobs.length}</span></h2>
        <div class="chips" role="group" aria-label="Фильтр по проекту">
          ${filters.map(item => '<button class="chip" type="button" data-filter="' + item.key + '" aria-pressed="' + (item.key === filter) + '">' +
            (item.key === 'all' ? '' : logoTile(item, 'xs')) + escape(item.name) + '</button>').join('')}
        </div>
      </div>
      ${cards.length ? '<div class="vacancies">' + cards.join('') + '</div>' : '<div class="panel empty">Открытых вакансий пока нет</div>'}
    </section>
    <section class="alerts" id="notifications" aria-labelledby="alert-title">
      <span class="notice-mark">${icon('bell')}</span>
      <div class="alert-text"><strong id="alert-title">Новые вакансии в Telegram</strong><p>Бот пришлёт сообщение, когда появится новая вакансия.</p></div>
      <button class="btn ${subscribed ? 'ghost' : 'primary'}" type="button" id="subscribe">${subscribed ? 'Отключить уведомления' : 'Включить уведомления'}</button>
    </section>`);
  if (focusFilter) main.querySelector('[aria-pressed="true"][data-filter]')?.focus();
}

function renderProjects(key) {
  const selected = key ? project(key) : null;
  if (key && !selected) return unavailable('Проект не найден.', '#projects', 'Все проекты');
  const entries = selected ? [selected] : state.catalog.projects;
  const heading = selected ? back('#projects', 'Все проекты') : '<div class="page-head"><h1>Проекты</h1><p>Чем занимается каждая команда и как к ней присоединиться</p></div>';
  const headingTag = selected ? 'h1' : 'h2';
  const subsectionTag = selected ? 'h2' : 'h3';
  render(heading + '<div class="project-grid' + (selected ? ' single' : '') + '">' + entries.map(item => {
    const vacancies = state.catalog.jobs.filter(entry => entry.project === item.key);
    return `<article class="project-profile">
      <div class="profile-name">${logoTile(item, 'xl')}<div>
        <${headingTag}>${escape(item.name)}</${headingTag}><span>${escape(item.description)}</span>
        ${item.site ? `<a class="site-link" href="https://${escape(item.site)}" target="_blank" rel="noopener">${escape(item.site)}${icon('out')}</a>` : ''}
      </div></div>
      <div class="profile-copy"><p>${escape(item.overview)}</p></div>
      ${item.cooperation ? `<div class="profile-copy"><${subsectionTag}>Как присоединиться</${subsectionTag}><p>${escape(item.cooperation)}</p></div>` : ''}
      <div class="profile-openings">
        ${vacancies.length
          ? `<${subsectionTag}>Открытые вакансии</${subsectionTag}><ul>` + vacancies.map(entry => `<li>
            <div><a href="#job/${entry.slug}">${escape(entry.title)}</a><p>${escape(entry.pay)}</p></div>
            ${button('#application/' + entry.slug, 'Откликнуться', 'ghost small')}
          </li>`).join('') + '</ul>'
          : '<p class="quiet">Открытых вакансий пока нет</p>' +
            button('#application/project-' + item.key, 'Предложить сотрудничество', 'ghost')}
      </div>
    </article>`;
  }).join('') + '</div>');
}

function renderJob(slug) {
  const item = job(slug);
  if (!item) return unavailable('Вакансия закрыта или больше недоступна.');
  const info = project(item.project);
  render(back('#catalog', 'Все вакансии') + `
    <div class="detail-layout">
      <article class="detail">
        <a class="detail-project" href="#projects/${info.key}">${logoTile(info, 'md')}<span><strong>${escape(info.name)}</strong><small>${escape(info.description)}</small></span></a>
        <h1>${escape(item.title)}</h1>
        <p class="lead">${escape(item.summary)}</p>
        <h2>Что нужно делать</h2><p class="preserve">${escape(item.duties)}</p>
        <h2>Формат работы</h2><p>Удалённо, со свободным графиком. Можно совмещать с учёбой или основной работой.</p>
      </article>
      <aside class="panel pay-panel">
        <span class="label">Оплата</span>
        <strong class="pay-figure">${escape(item.pay)}</strong>
        ${item.payNote ? '<p class="preserve">' + escape(item.payNote) + '</p>' : ''}
        ${button('#application/' + item.slug, 'Откликнуться', 'primary large wide')}
      </aside>
    </div>`);
}

function unavailable(message, url = '#catalog', label = 'Все вакансии') {
  render('<div class="panel notice"><p>' + escape(message) + '</p>' + button(url, label, 'ghost') + '</div>');
}

/* Анкета кандидата */

function openForm(target) {
  if (state.application?.target !== target) {
    const user = state.session.user;
    state.application = {
      target, step: 0, result: null,
      values: {
        name: user?.name || '', contact: user?.username ? '@' + user.username : '',
        target, direction: target.startsWith('project-') ? 'other' : 'search', experience: [],
        extraExperience: '', skills: '', example: '', workload: '', idea: '', portfolio: '',
      },
    };
  }
  renderApplication();
}

const formSteps = ['Основное', 'Опыт', 'Предложение'];

function option(value, label, selected) {
  return '<option value="' + escape(value) + '"' + (String(value) === String(selected) ? ' selected' : '') + '>' + escape(label) + '</option>';
}

function inputField(name, label, value = '', config = {}) {
  const attrs = (config.required ? ' required' : '') + (config.max ? ' maxlength="' + config.max + '"' : '') +
    (config.min ? ' minlength="' + config.min + '"' : '') +
    (config.type ? ' type="' + config.type + '"' : '') +
    (config.autocomplete ? ' autocomplete="' + config.autocomplete + '"' : '') +
    (config.placeholder ? ' placeholder="' + escape(config.placeholder) + '"' : '');
  const field = config.area ? '<textarea name="' + name + '"' + attrs + (config.rows ? ' rows="' + config.rows + '"' : '') + '>' + escape(value) + '</textarea>'
    : '<input name="' + name + '" value="' + escape(value) + '"' + attrs + '>';
  return '<label class="field' + (config.full ? ' full' : '') + '"><span>' + escape(label) + '</span>' + field +
    (config.hint ? '<small>' + escape(config.hint) + '</small>' : '') + '</label>';
}

function renderApplication() {
  const { values, result, step } = state.application;
  if (result) {
    render('<section class="panel notice success"><span class="notice-mark">' + icon('check') + '</span><h1>' +
      (result.duplicate ? 'Анкета уже отправлена' : 'Анкета отправлена') +
      '</h1><p>Если команда захочет обсудить сотрудничество, она напишет по указанному контакту.</p>' +
      button('#catalog', 'Вернуться к вакансиям', 'ghost') + '</section>');
    return;
  }
  let fields;
  if (step === 0) {
    const general = values.target.startsWith('project-');
    const list = state.catalog.jobs.map(item => option(item.slug, project(item.project).name + ' · ' + item.title, values.target)).join('');
    fields = `
      <div class="form-grid">
        ${inputField('name', 'Как к тебе обращаться?', values.name, { required: true, max: 100, autocomplete: 'name' })}
        ${inputField('contact', 'Как с тобой связаться?', values.contact, { required: true, min: 3, max: 160, placeholder: '@username или телефон' })}
      </div>
      <label class="field"><span>Вакансия или проект</span><select name="target" required>
        ${option('', 'Выбери вакансию или проект', values.target)}
        ${list ? '<optgroup label="Открытые вакансии">' + list + '</optgroup>' : ''}
        <optgroup label="Предложения по проектам">${state.catalog.projects.map(item => option('project-' + item.key, item.name, values.target)).join('')}</optgroup>
      </select></label>
      <fieldset class="fieldset"><legend>Чем хочешь заниматься?</legend>
        <div class="choices">${Object.entries(state.catalog.directions).map(([key, label]) =>
          '<label class="option"><input type="radio" name="direction" value="' + key + '" required' +
          (key === values.direction ? ' checked' : '') + (key === 'search' && general ? ' disabled' : '') + '><span>' + escape(label.replace(/\.$/, '')) + '</span></label>').join('')}
        </div>
      </fieldset>`;
  } else if (step === 1) {
    fields = `
      <fieldset class="fieldset"><legend>Что ты уже делал(а)?</legend>
        <div class="choices">${state.catalog.experience.map(label =>
          '<label class="option"><input type="checkbox" name="experience" value="' + escape(label) + '"' +
          (values.experience.includes(label) ? ' checked' : '') + '><span>' + escape(label) + '</span></label>').join('')}</div>
      </fieldset>
      ${inputField('extraExperience', 'Другой опыт', values.extraExperience, { max: 160, placeholder: 'Свой вариант, если нужен' })}
      ${inputField('skills', 'Что умеешь и чем можешь помочь проекту?', values.skills, { area: true, max: 2000, required: true })}
      ${inputField('example', 'Пример из работы, учёбы или своего проекта', values.example, { area: true, max: 2000, hint: 'Необязательно' })}
      <label class="field"><span>Сколько времени в неделю готов(а) уделять проекту?</span><select name="workload" required>
        ${option('', 'Выбери вариант', values.workload)}
        ${state.catalog.workloads.map(label => option(label, label, values.workload)).join('')}
      </select></label>`;
  } else {
    const required = values.direction === 'other';
    fields = inputField('idea', 'Что хочешь предложить проекту?', values.idea, {
      area: true, max: 2500, required, rows: 5, hint: required ? 'Опиши задачу, которую готов(а) взять на себя, и с чего начнёшь' :
        'Необязательно. Если есть идея или другая роль, расскажи, что готов(а) сделать',
    }) + inputField('portfolio', 'Ссылка на пример работы или портфолио', values.portfolio, { max: 400, hint: 'Необязательно' });
  }
  const progress = formSteps.map((name, index) =>
    '<span class="step' + (index < step ? ' complete' : '') + '"' + (step === index ? ' aria-current="step"' : '') + '><b>' + (index + 1) + '</b>' + name + '</span>').join('');
  render(`
    <div class="page-head"><h1>Анкета</h1><p>Расскажи о своём опыте, чтобы команда могла связаться с тобой по отклику</p></div>
    <div class="narrow"><div class="steps" aria-label="Этапы анкеты">${progress}</div>
      <form class="panel" id="application-form">
        <div class="fields">${fields}</div>
        <p class="field-error" role="alert"></p>
        <div class="form-actions">
          ${step ? '<button class="btn ghost" type="button" id="application-back">Назад</button>' : ''}
          <div class="end"><button class="btn primary" type="submit">${step === 2 ? 'Отправить анкету' : 'Продолжить'}</button></div>
        </div>
      </form>
      ${identityNotice('Для отправки анкеты откройте приложение в Telegram.')}
    </div>`);
}

function collectApplication(form) {
  const { values, step } = state.application;
  const data = new FormData(form);
  if (step === 1) values.experience = data.getAll('experience');
  for (const [key, value] of data) {
    if (key !== 'experience') values[key] = value.trim();
  }
}

async function applicationNext(form) {
  const entry = state.application;
  collectApplication(form);
  if (entry.step === 1 && !entry.values.experience.length && !entry.values.extraExperience) {
    setError(form, 'Укажи опыт или выбери «Пока нет опыта».');
    return;
  }
  if (entry.step < 2) {
    entry.step += 1;
    renderApplication();
    scrollTop();
    return;
  }
  await withForm(form, async () => {
    const { target, ...answers } = entry.values;
    const general = target.startsWith('project-');
    const result = await api('/applications', {
      method: 'POST', body: { ...answers, slug: general ? '' : target, project: general ? target.slice(8) : job(target)?.project },
    });
    entry.result = result;
    if (state.application === entry && state.route.startsWith('application')) {
      renderApplication();
      scrollTop();
    }
  });
}

/* Работодателям */

function renderEmployer() {
  const access = state.session.user?.access;
  let status = '';
  if (hasDesk()) {
    status = '<div class="panel notice">' + '<p>Кабинет открыт' + (access?.expires ? ' до ' + date(access.expires) : '') + '</p>' + button('#desk', 'Перейти в кабинет', 'primary') + '</div>';
  } else if (access?.blocked) {
    status = '<div class="panel notice warn"><p>Доступ к кабинету ограничен администратором. Вакансии скрыты из каталога.</p></div>';
  } else if (access) {
    status = '<div class="panel notice warn"><p>Доступ к кабинету закончился ' + date(access.expires) + '. Вакансии скрыты из каталога, анкеты сохранены. Напишите @kemarp, чтобы продлить доступ.</p></div>';
  }
  render(`
    <div class="page-head"><h1>Работодателям</h1><p>Разместите вакансию в мини‑аппе и получайте анкеты кандидатов в личном кабинете</p></div>
    <div class="narrow">
      ${status}
      <section class="panel how">
        <ol class="how-steps">
          <li><b>1</b><div><strong>Напишите @siemng</strong><p>Расскажите о проекте и вакансии. Размещение платное, стоимость и срок обсуждаются в Telegram.</p></div></li>
          <li><b>2</b><div><strong>Получите приглашение</strong><p>Ссылка открывает кабинет на оплаченный срок. Дата окончания всегда видна в кабинете.</p></div></li>
          <li><b>3</b><div><strong>Публикуйте и разбирайте анкеты</strong><p>Добавьте проект с логотипом, опубликуйте вакансию и отмечайте статус каждой анкеты.</p></div></li>
        </ol>
        <div class="actions"><a class="btn primary" href="https://t.me/siemng" target="_blank" rel="noopener">Написать @siemng</a></div>
      </section>
    </div>`);
}

function renderInvite(code) {
  if (!state.session.user) {
    const url = state.session.appUrl + '=invite_' + code;
    render('<div class="page-head"><h1>Приглашение работодателя</h1></div><div class="panel notice"><p>Откройте приглашение в своём аккаунте Telegram.</p>' +
      button(url, 'Открыть в Telegram', 'primary') + '</div>');
    return;
  }
  render(`<div class="page-head"><h1>Приглашение работодателя</h1></div>
    <form class="panel notice" id="accept-invite">
      <p>Активируйте личный кабинет, чтобы размещать вакансии и получать анкеты кандидатов. Срок доступа начнётся с момента активации.</p>
      <p class="field-error" role="alert"></p>
      <div class="actions"><button class="btn primary" type="submit">Принять приглашение</button></div>
    </form>`);
}

/* Кабинет */

const jobStatusNames = { draft: 'Черновик', live: 'Опубликована', closed: 'Закрыта' };
const projectStatusNames = { live: 'В каталоге', hidden: 'Скрыт' };

function statusTag(kind, name) {
  return '<span class="status ' + kind + '"><i></i>' + escape(name) + '</span>';
}

function ownerLabel(item) {
  if (!isAdmin() || item.owner === undefined) return '';
  const own = item.ownerUsername === state.session.user.username;
  return own ? '' : ' · ' + escape(item.ownerUsername ? '@' + item.ownerUsername : item.ownerName || 'работодатель');
}

function deskShell(active, content) {
  const { desk } = state;
  const user = state.session.user;
  const fresh = desk.applications.filter(item => item.status === 'new').length;
  const tabs = [
    ['desk', 'Обзор', ''],
    ['desk/projects', 'Проекты', desk.projects.length],
    ['desk/jobs', 'Вакансии', desk.jobs.length],
    ['desk/inbox', 'Анкеты', fresh ? fresh + ' ' + plural(fresh, ['новая', 'новые', 'новых']) : desk.applications.length],
    ...(isAdmin() ? [
      ['desk/employers', 'Работодатели', desk.employers.length],
      ['desk/templates', 'Шаблоны рассылок', ''],
    ] : []),
  ];
  let meta = isAdmin() ? 'Администратор' : 'Работодатель';
  if (user.username) meta += ' · @' + escape(user.username);
  if (!isAdmin() && desk.access) meta += desk.access.expires ? ' · доступ до ' + date(desk.access.expires) : ' · бессрочный доступ';
  return `<div class="desk-head"><div><h1>Кабинет</h1><p>${meta}</p></div></div>
    <nav class="tabs${isAdmin() ? ' tabs-admin' : ''}" aria-label="Разделы кабинета">${tabs.map(([href, label, extra]) =>
      `<a href="#${href}"${href === active ? ' aria-current="page"' : ''}>${label}${extra !== '' ? '<span>' + extra + '</span>' : ''}</a>`).join('')}</nav>
    ${content}`;
}

function accessCard() {
  const access = state.desk.access;
  if (!access) return '';
  if (!access.expires) return '<section class="panel access"><span class="label">Доступ</span><strong class="figure">Без срока</strong></section>';
  const left = daysLeft(access.expires);
  const total = Math.max(1, Math.round((access.expires - access.since) / 86400));
  const share = Math.min(100, Math.max(3, Math.round(left / total * 100)));
  const urgent = left <= 7;
  return `<section class="panel access${urgent ? ' urgent' : ''}">
    <div class="access-top">
      <div><span class="label">Доступ к кабинету до</span><strong class="figure">${date(access.expires)}</strong></div>
      <span class="days">${left > 0 ? 'осталось ' + count(left, DAYS) : 'последний день'}</span>
    </div>
    <div class="meter" role="img" aria-label="Осталось ${left} из ${total} дней"><i data-size="${share}%"></i></div>
    <p>После этой даты кабинет закроется, а вакансии скроются из каталога. Чтобы продлить доступ, напишите @kemarp.</p>
    <a class="btn ${urgent ? 'primary' : 'ghost'} small" href="https://t.me/kemarp" target="_blank" rel="noopener">Продлить доступ</a>
  </section>`;
}

function alertsPanel() {
  if (state.session.user.reachable) return '';
  return `<section class="panel inline-notice"><p>Разрешите боту писать вам, чтобы получать сообщения о новых анкетах</p>
    <button class="btn ghost small" id="employer-alerts" type="button">Разрешить</button></section>`;
}

function statTile(label, value, note = '') {
  return '<div class="stat"><span class="label">' + label + '</span><strong>' + value + '</strong>' + (note ? '<small>' + note + '</small>' : '') + '</div>';
}

function weekChange(stats) {
  const difference = stats.applications.week - stats.applications.previousWeek;
  if (!stats.applications.previousWeek && !stats.applications.week) return 'пока без анкет';
  if (difference === 0) return 'столько же, сколько неделей раньше';
  return (difference > 0 ? '+' : '−') + Math.abs(difference) + ' к прошлой неделе';
}

function dailyChart(daily) {
  const top = Math.max(4, ...daily.map(item => item.count));
  const ticks = [top, Math.round(top / 2), 0];
  return `<figure class="chart">
    <figcaption><strong>Анкеты по дням</strong><span>последние 14 дней</span></figcaption>
    <div class="chart-body">
      <div class="chart-ticks">${ticks.map(value => '<span>' + value + '</span>').join('')}</div>
      <div class="bars">${daily.map((item, index) => `<div class="bar${index === daily.length - 1 ? ' today' : ''}" title="${shortDate(item.day)}: ${item.count}">
        <i data-size="${Math.round(item.count / top * 100)}%"></i><span>${index % 2 === daily.length % 2 || index === daily.length - 1 ? shortDate(item.day) : ''}</span></div>`).join('')}</div>
    </div>
  </figure>`;
}

function renderOverview() {
  const { desk } = state;
  const recent = desk.applications.slice(0, 4);
  const recentList = recent.length ? '<div class="rows">' + recent.map(applicationRow).join('') + '</div>' : '<p class="empty">Анкет пока нет</p>';
  let body;
  if (isAdmin()) {
    const stats = desk.stats;
    const topProject = Math.max(1, ...stats.projects.map(item => item.applications));
    body = `
      <div class="stats">
        ${statTile('Анкеты за 7 дней', number(stats.applications.week), weekChange(stats))}
        ${statTile('Новые анкеты', number(stats.applications.fresh), 'всего ' + count(stats.applications.total, ANSWERS))}
        ${statTile('Открытые вакансии', number(stats.jobs.live), number(stats.jobs.draft) + ' в черновиках')}
        ${statTile('Работодатели с доступом', number(stats.employers.active), stats.employers.soon ? 'у ' + stats.employers.soon + ' доступ кончится за неделю' : number(stats.employers.expired) + ' с истёкшим доступом')}
        ${statTile('Пользователи', number(stats.people), number(stats.subscribers) + ' подписаны на вакансии')}
      </div>
      <div class="overview-grid">
        <section class="panel">${dailyChart(stats.daily)}</section>
        <section class="panel">
          <h2 class="subheading">Анкеты по проектам</h2>
          <div class="ranking">${stats.projects.map(item => `<div class="rank">
            ${logoTile(item, 'sm')}<div class="rank-main"><div class="rank-line"><strong>${escape(item.name)}</strong><span>${number(item.applications)}</span></div>
            <div class="thin"><i data-size="${Math.round(item.applications / topProject * 100)}%"></i></div>
            <small>${item.live ? count(item.live, VACANCIES) + ' в каталоге' : 'нет открытых вакансий'}</small></div></div>`).join('')}</div>
        </section>
      </div>
      <section class="panel"><div class="bar-head"><h2 class="subheading">Последние анкеты</h2>${button('#desk/inbox', 'Все анкеты', 'ghost small')}</div>${recentList}</section>`;
  } else {
    const live = desk.jobs.filter(item => item.status === 'live').length;
    const fresh = desk.applications.filter(item => item.status === 'new').length;
    body = `
      ${accessCard()}
      <div class="stats three">
        ${statTile('Проекты', number(desk.projects.length), desk.projects.filter(item => item.status === 'live').length + ' в каталоге')}
        ${statTile('Вакансии в каталоге', number(live), desk.jobs.length - live ? (desk.jobs.length - live) + ' в черновиках или закрыты' : '')}
        ${statTile('Новые анкеты', number(fresh), 'всего ' + count(desk.applications.length, ANSWERS))}
      </div>
      ${!desk.projects.length ? `<section class="panel inline-notice"><p>Начните с проекта: добавьте название, описание и логотип. Потом к нему можно прикрепить вакансии.</p>${button('#desk/project/new', 'Добавить проект', 'primary small')}</section>` : ''}
      <section class="panel"><div class="bar-head"><h2 class="subheading">Последние анкеты</h2>${button('#desk/inbox', 'Все анкеты', 'ghost small')}</div>${recentList}</section>`;
  }
  render(deskShell('desk', alertsPanel() + body));
}

function renderDeskProjects() {
  const { desk } = state;
  const rows = desk.projects.map(item => `<div class="row">
      ${logoTile(item, 'md')}
      <div class="row-main"><strong>${escape(item.name)}</strong>
        <p>${statusTag(item.status, projectStatusNames[item.status])} · ${count(item.live, VACANCIES)} · ${count(item.count, ANSWERS)}${ownerLabel(item)}</p></div>
      <div class="row-actions">${button('#desk/project/' + item.key, 'Изменить', 'ghost small')}</div>
    </div>`).join('');
  render(deskShell('desk/projects', `<section class="panel">
    <div class="bar-head"><h2 class="subheading">Проекты</h2>${button('#desk/project/new', 'Добавить проект', 'primary small')}</div>
    ${rows ? '<div class="rows">' + rows + '</div>' : '<p class="empty">Проектов пока нет. Добавьте первый, чтобы публиковать вакансии.</p>'}
  </section>`));
}

function renderDeskJobs() {
  const { desk } = state;
  const rows = desk.jobs.map(item => `<div class="row">
      ${logoTile(deskProject(item.project), 'md')}
      <div class="row-main"><strong>${escape(item.title)}</strong>
        <p>${statusTag(item.status, jobStatusNames[item.status])} · ${escape(deskProject(item.project)?.name || '')}${ownerLabel(item)}</p></div>
      <div class="row-actions">
        ${button('#desk/inbox/' + item.slug, item.fresh ? item.count + ' · ' + item.fresh + ' ' + plural(item.fresh, ['новая', 'новые', 'новых']) : count(item.count, ANSWERS), 'ghost small')}
        ${button('#desk/job/' + item.slug, 'Изменить', 'ghost small')}
      </div>
    </div>`).join('');
  const create = desk.projects.length ? button('#desk/job/new', 'Создать вакансию', 'primary small') : button('#desk/project/new', 'Сначала добавить проект', 'ghost small');
  render(deskShell('desk/jobs', `<section class="panel">
    <div class="bar-head"><h2 class="subheading">Вакансии</h2>${create}</div>
    ${rows ? '<div class="rows">' + rows + '</div>' : '<p class="empty">Вакансий пока нет</p>'}
  </section>`));
}

function applicationRow(entry) {
  const info = deskProject(entry.project);
  const status = state.desk.statuses[entry.status];
  return `<a class="row link" href="#desk/entry/${entry.id}">
    ${logoTile(info, 'sm')}
    <div class="row-main"><strong>${escape(entry.answers.name)}</strong>
      <p>${escape(entry.title || 'Предложение по проекту ' + (info?.name || ''))} · ${shortDate(entry.created)}</p></div>
    ${statusTag(entry.status, status)}
  </a>`;
}

function renderInbox(target) {
  const { desk, inbox } = state;
  if (target) inbox.target = target;
  if (inbox.target !== 'all' && inbox.target !== 'general' && !desk.jobs.some(item => item.slug === inbox.target)) inbox.target = 'all';
  const list = desk.applications.filter(item =>
    (inbox.status === 'all' || item.status === inbox.status) &&
    (inbox.target === 'all' || (inbox.target === 'general' ? !item.slug : item.slug === inbox.target)));
  const statusFilters = [['all', 'Все'], ...Object.entries(desk.statuses)];
  render(deskShell('desk/inbox', `<section class="panel">
    <div class="inbox-tools">
      <div class="chips" role="group" aria-label="Статус анкеты">${statusFilters.map(([key, label]) => {
        const amount = key === 'all' ? desk.applications.length : desk.applications.filter(item => item.status === key).length;
        return `<button class="chip" type="button" data-inbox-status="${key}" aria-pressed="${inbox.status === key}">${label}<span>${amount}</span></button>`;
      }).join('')}</div>
      <label class="field compact"><span class="visually-hidden">Вакансия</span><select id="inbox-target">
        ${option('all', 'Все вакансии и предложения', inbox.target)}
        ${desk.jobs.map(item => option(item.slug, item.title, inbox.target)).join('')}
        ${option('general', 'Предложения по проектам', inbox.target)}
      </select></label>
    </div>
    ${list.length ? '<div class="rows">' + list.map(applicationRow).join('') + '</div>' : '<p class="empty">Анкет с такими условиями нет</p>'}
  </section>`));
}

function renderEntry(id) {
  const entry = state.desk.applications.find(item => String(item.id) === id);
  if (!entry) return unavailable('Анкета не найдена.', '#desk/inbox', 'Все анкеты');
  const a = entry.answers;
  const info = deskProject(entry.project);
  const contact = /^@[A-Za-z0-9_]{5,32}$/.test(a.contact) ? '<a href="https://t.me/' + escape(a.contact.slice(1)) + '" target="_blank" rel="noopener">' + escape(a.contact) + '</a>' : escape(a.contact);
  const details = [
    ['Направление', a.direction], ['Опыт', [...a.experience, a.extraExperience].filter(Boolean).join(', ')],
    ['Навыки', a.skills], ['Пример', a.example], ['Время в неделю', a.workload], ['Предложение', a.idea], ['Ссылка на работу', a.portfolio],
  ];
  render(back('#desk/inbox', 'Все анкеты') + `
    <div class="entry-layout">
      <article class="panel">
        <div class="entry-head">${logoTile(info, 'md')}<div><h1>${escape(a.name)}</h1>
          <p>${escape(info?.name || '')} · ${escape(entry.title || 'Предложение по проекту')} · ${date(entry.created)}</p></div></div>
        <dl class="answers">
          <div><dt>Контакт</dt><dd>${contact}</dd></div>
          ${details.filter(([, value]) => value).map(([label, value]) => '<div><dt>' + label + '</dt><dd class="preserve">' + escape(value) + '</dd></div>').join('')}
        </dl>
      </article>
      <form class="panel entry-manage" id="entry-form" data-id="${entry.id}">
        <h2 class="subheading">Работа с анкетой</h2>
        <fieldset class="fieldset"><legend>Статус</legend><div class="segmented">
          ${Object.entries(state.desk.statuses).map(([key, label]) => `<label class="seg"><input type="radio" name="status" value="${key}"${entry.status === key ? ' checked' : ''}><span>${label}</span></label>`).join('')}
        </div></fieldset>
        ${inputField('note', 'Заметка для команды', entry.note, { area: true, max: 1500, rows: 4, hint: 'Кандидат её не видит' })}
        ${entry.updated ? '<p class="hint">Изменено ' + date(entry.updated) + '</p>' : ''}
        <p class="field-error" role="alert"></p>
        <div class="form-actions">
          <button class="btn danger small" type="button" id="delete-entry">Удалить анкету</button>
          <div class="end"><button class="btn primary" type="submit">Сохранить</button></div>
        </div>
      </form>
    </div>`);
}

function employerState(item) {
  if (item.blocked) return statusTag('blocked', 'Доступ ограничен');
  if (!item.expires) return statusTag('live', 'Без срока');
  const left = daysLeft(item.expires);
  if (left <= 0) return statusTag('closed', 'Истёк ' + shortDate(item.expires));
  return statusTag(left <= 7 ? 'soon' : 'live', 'До ' + shortDate(item.expires) + ' · ' + count(left, DAYS));
}

function renderEmployers() {
  const { desk } = state;
  const today = new Date(Date.now() + 86400000).toISOString().slice(0, 10);
  const people = desk.employers.map(item => `<article class="employer">
      <div class="employer-top">
        <div><strong>${escape(item.username ? '@' + item.username : item.name)}</strong>
          <p>${escape(item.name)} · с ${date(item.created)}</p></div>
        ${employerState(item)}
      </div>
      <p class="employer-counts">${count(item.projects, ['проект', 'проекта', 'проектов'])} · ${count(item.live, VACANCIES)} в каталоге · ${count(item.applications, ANSWERS)}</p>
      <form class="employer-actions" data-employer="${item.id}">
        <div class="row-actions">
          <button class="btn ghost small" type="button" data-employer-action="extend" data-days="7">+7 дней</button>
          <button class="btn ghost small" type="button" data-employer-action="extend" data-days="30">+30 дней</button>
          <label class="date-field"><span class="visually-hidden">Доступ до</span><input type="date" name="date" min="${today}" value="${item.expires && item.expires > nowSeconds() ? new Date(item.expires * 1000).toISOString().slice(0, 10) : ''}"></label>
          <button class="btn ghost small" type="button" data-employer-action="date">Сохранить дату</button>
          ${item.blocked
            ? '<button class="btn primary small" type="button" data-employer-action="unblock">Вернуть доступ</button>'
            : '<button class="btn danger small" type="button" data-employer-action="block">Ограничить</button>'}
        </div>
        <p class="field-error" role="alert"></p>
      </form>
    </article>`).join('');
  const invites = desk.invites.length ? '<div class="pending"><span class="label">Ждут активации</span>' + desk.invites.map(item =>
    '<p>@' + escape(item.username) + ' · ' + count(item.days, DAYS) + ' доступа · ссылка до ' + shortDate(item.expires) + '</p>').join('') + '</div>' : '';
  render(deskShell('desk/employers', `
    <section class="panel">
      <h2 class="subheading">Пригласить работодателя</h2>
      <form id="invite-form" class="invite-form">
        ${inputField('username', 'Telegram работодателя', '', { required: true, max: 33, placeholder: '@username' })}
        <label class="field"><span>Срок доступа</span><select name="days">${desk.periods.map(days => option(days, count(days, DAYS), 30)).join('')}</select></label>
        <div class="invite-submit"><button class="btn primary" type="submit">Создать ссылку</button></div>
        <div id="invite-result" class="full"></div>
        <p class="field-error full" role="alert"></p>
      </form>
      ${invites}
    </section>
    <section class="panel">
      <h2 class="subheading">Работодатели</h2>
      ${people ? '<div class="employer-list">' + people + '</div>' : '<p class="empty">Работодатели появятся здесь после активации приглашения</p>'}
    </section>`));
}

function renderTemplates() {
  const cards = state.templates.map(item => {
    const { kind, active, draft } = item;
    const edit = item.editUrl ? `<a class="btn ghost small" data-template-edit href="${escape(item.editUrl)}" target="_blank" rel="noopener">${draft ? 'Изменить черновик в боте' : 'Изменить в боте'}</a>` : '';
    return `<article class="panel template-card" data-template-kind="${kind}">
      <div class="template-head">
        <div><h3 class="subheading">${escape(item.label)}</h3><p class="template-note">${escape(item.audience)}</p></div>
        ${edit}
      </div>
      <div class="template-variables" aria-label="Переменные">${item.variables.map(token => '<code>' + escape(token) + '</code>').join('')}</div>
      <details class="template-current">
        <summary>${active.updated ? 'Текущий шаблон' : 'Шаблон по умолчанию'}</summary>
        <p class="template-text">${escape(active.text)}</p>
      </details>
      ${draft ? `<div class="template-draft" data-revision="${draft.revision}">
        <p class="label">${draft.testedAt ? 'Черновик · тест отправлен' : 'Черновик'}</p>
        <p class="template-text">${escape(draft.text)}</p>
        <div class="row-actions">
          <button type="button" class="btn ${draft.testedAt ? 'ghost' : 'primary'} small" data-template-action="test">Отправить тест себе</button>
          <button type="button" class="btn ${draft.testedAt ? 'primary' : 'ghost'} small template-save" data-template-action="save"${draft.testedAt ? '' : ' disabled'}>Сохранить</button>
          <button type="button" class="btn ghost small" data-template-action="cancel">Удалить черновик</button>
        </div>
      </div>` : ''}
    </article>`;
  }).join('');
  render(deskShell('desk/templates', `
    <div class="bar-head"><h2 class="subheading">Шаблоны рассылок</h2>
      <button type="button" class="btn ghost small" id="refresh-templates">Обновить</button>
    </div>
    <p class="template-intro">${demo ? 'В деморежиме можно посмотреть шаблоны. Редактор и тестовые сообщения доступны после подключения бота.' :
      'Откройте чат с ботом и нажмите «Старт», если появится эта кнопка. Отправьте текст с оформлением и премиум-эмодзи, затем проверьте тестовое сообщение перед сохранением.'}</p>
    ${cards}`));
}

async function updateTemplates(control) {
  if (templateRequest) return;
  templateRequest = true;
  const ticket = visit;
  control.disabled = true;
  try {
    const operation = control.dataset.templateAction;
    let message;
    if (operation) {
      const { templateKind } = control.closest('[data-template-kind]').dataset;
      const { revision } = control.closest('[data-revision]').dataset;
      const result = await api('/admin/templates/' + templateKind + '/' + operation, { method: 'POST', body: { revision } });
      if (ticket !== visit) return;
      state.templates = result.templates;
      message = result.message;
    } else {
      const templates = await api('/admin/templates');
      if (ticket !== visit) return;
      state.templates = templates;
      message = 'Шаблоны обновлены';
    }
    renderTemplates();
    toast(message);
  } catch (error) {
    if (ticket === visit) toast(report(error));
  } finally {
    templateRequest = false;
    control.disabled = false;
  }
}

function renderProjectEditor(key) {
  const item = key ? state.desk.projects.find(entry => entry.key === key) : null;
  if (key && !item) return unavailable('Проект не найден.', '#desk/projects', 'Все проекты');
  state.draftLogo = item?.logo || '';
  const status = item?.status || 'live';
  render(back('#desk/projects', 'Все проекты') + `<div class="page-head"><h1>${item ? 'Проект ' + escape(item.name) : 'Новый проект'}</h1></div>
    <form class="panel narrow" id="project-form" data-key="${key || ''}">
      <div class="logo-editor">
        <div id="logo-preview">${logoTile({ logo: state.draftLogo, name: item?.name || 'П', color: item?.color || '#2a2d38' }, 'xl')}</div>
        <div class="logo-controls">
          <strong>Логотип</strong>
          <p class="hint">Квадратная картинка PNG, JPG или WebP. Мы уменьшим её до 256 точек.</p>
          <div class="row-actions">
            <label class="btn ghost small file-button">Загрузить<input type="file" id="logo-file" accept="image/png,image/jpeg,image/webp"></label>
            <button class="btn ghost small" type="button" id="logo-remove">Убрать</button>
          </div>
        </div>
      </div>
      <div class="fields">
        <div class="form-grid">
          ${inputField('name', 'Название', item?.name, { required: true, max: 60 })}
          ${inputField('site', 'Сайт', item?.site, { max: 120, placeholder: 'example.ru', hint: 'Необязательно' })}
        </div>
        ${inputField('description', 'Чем занимается, коротко', item?.description, { required: true, max: 80, placeholder: 'Например, онлайн‑открытки' })}
        ${inputField('overview', 'О проекте', item?.overview, { required: true, area: true, max: 700 })}
        ${inputField('cooperation', 'Как присоединиться', item?.cooperation, { area: true, max: 700, hint: 'Показываем на странице проекта и в карточке «Сотрудничество»' })}
        <div class="form-grid">
          <label class="field"><span>Цвет плитки без логотипа</span><input type="color" name="color" value="${escape(item?.color || '#2a2d38')}"></label>
          <fieldset class="fieldset"><legend>Каталог</legend><div class="segmented">
            ${Object.entries(projectStatusNames).map(([value, label]) => `<label class="seg"><input type="radio" name="status" value="${value}"${status === value ? ' checked' : ''}><span>${label === 'Скрыт' ? 'Скрыть' : 'Показывать'}</span></label>`).join('')}
          </div></fieldset>
        </div>
      </div>
      <p class="field-error" role="alert"></p>
      <div class="form-actions"><div class="end"><button class="btn primary" type="submit">${item ? 'Сохранить' : 'Добавить проект'}</button></div></div>
    </form>`);
}

function updateLogoPreview(form) {
  const values = Object.fromEntries(new FormData(form));
  document.querySelector('#logo-preview').innerHTML = logoTile({ logo: state.draftLogo, name: values.name || 'П', color: values.color }, 'xl');
  paint();
}

async function readLogo(file) {
  if (file.size > 8 * 1024 * 1024) throw new Error('Файл слишком большой. Выберите картинку до 8 МБ.');
  const bitmap = await createImageBitmap(file);
  const size = 256;
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = size;
  const context = canvas.getContext('2d');
  const side = Math.min(bitmap.width, bitmap.height);
  context.drawImage(bitmap, (bitmap.width - side) / 2, (bitmap.height - side) / 2, side, side, 0, 0, size, size);
  let result = canvas.toDataURL('image/png');
  if (result.length > 280000) result = canvas.toDataURL('image/webp', 0.9);
  if (result.length > 280000) result = canvas.toDataURL('image/jpeg', 0.85);
  return result;
}

function renderJobEditor(slug) {
  const item = slug ? state.desk.jobs.find(entry => entry.slug === slug) : null;
  if (slug && !item) return unavailable('Вакансия не найдена.', '#desk/jobs', 'Все вакансии');
  const status = item?.status || 'draft';
  const projects = state.desk.projects;
  if (!projects.length) return unavailable('Сначала добавьте проект, к которому относится вакансия.', '#desk/project/new', 'Добавить проект');
  render(back('#desk/jobs', 'Все вакансии') + `<div class="page-head"><h1>${item ? 'Редактирование вакансии' : 'Новая вакансия'}</h1>
      ${item ? '<p>' + statusTag(status, jobStatusNames[status]) + ownerLabel(item) + '</p>' : ''}</div>
    <form class="panel narrow" id="job-form" data-slug="${slug || ''}">
      <div class="fields">
        <label class="field"><span>Проект</span><select name="project" required ${item?.published ? 'disabled' : ''}>
          ${projects.length > 1 ? option('', 'Выбрать проект', item?.project || '') : ''}
          ${projects.map(info => option(info.key, info.name + ownerLabel(info).replace(/<[^>]+>/g, ''), item?.project)).join('')}
        </select>${item?.published ? '<small>Проект опубликованной вакансии менять нельзя</small>' : ''}</label>
        ${inputField('title', 'Название вакансии', item?.title, { required: true, max: 110 })}
        ${inputField('summary', 'Короткое описание для каталога', item?.summary, { required: true, max: 230 })}
        ${inputField('duties', 'Задачи', item?.duties, { required: true, area: true, max: 2500, rows: 5 })}
        ${inputField('pay', 'Оплата', item?.pay, { required: true, max: 100, placeholder: 'Например, 20% от оплаты клиента' })}
        ${inputField('payNote', 'Подробности оплаты', item?.payNote, { area: true, max: 1000, hint: 'Необязательно' })}
      </div>
      <p class="field-error" role="alert"></p>
      <div class="form-actions">
        ${status === 'live' ? '<button class="btn danger" id="close-job" type="button">Закрыть вакансию</button>' : ''}
        <div class="end">
          ${status === 'draft' ? '<button class="btn ghost" type="submit" value="draft">Сохранить черновик</button>' : ''}
          ${status === 'closed' ? '<button class="btn ghost" type="submit" value="closed">Сохранить</button>' : ''}
          <button class="btn primary" type="submit" value="live">${status === 'live' ? 'Сохранить' : 'Опубликовать'}</button>
        </div>
      </div>
    </form>`);
}

async function saveJob(form, status, close = false) {
  const { slug } = form.dataset;
  const previous = state.desk.jobs.find(item => item.slug === slug);
  const values = close ? { ...previous } : Object.fromEntries(new FormData(form));
  if (previous?.published) values.project = previous.project;
  await withForm(form, async () => {
    await api('/desk/jobs' + (slug ? '/' + slug : ''), { method: slug ? 'PUT' : 'POST', body: { ...values, status } });
    state.catalog = await api('/catalog');
    toast(close ? 'Вакансия закрыта' : status === 'live' ? 'Вакансия в каталоге' : 'Вакансия сохранена');
    location.hash = 'desk/jobs';
  });
}

/* Навигация */

function scrollTop() {
  window.scrollTo(0, 0);
  main.focus({ preventScroll: true });
}

async function refreshDesk() {
  state.desk = await api('/desk');
}

async function navigate() {
  const ticket = ++visit;
  let route = location.hash.slice(1) || 'catalog';
  if (route.startsWith('employer/') && !route.startsWith('employer/invite/')) route = 'desk';
  state.route = route;
  markNavigation(route);
  if (route === 'catalog' || route === 'notifications') {
    renderCatalog();
    if (route === 'notifications') document.querySelector('#notifications').scrollIntoView({ block: 'center' });
    else scrollTop();
    return;
  }
  const [scope, section = '', param = ''] = route.split('/');
  if (scope === 'job') renderJob(section);
  else if (scope === 'projects') renderProjects(section);
  else if (scope === 'application') openForm(section);
  else if (route === 'employer') renderEmployer();
  else if (scope === 'employer' && section === 'invite' && /^[A-Za-z0-9_-]{20,40}$/.test(param)) renderInvite(param);
  else if (scope === 'desk' && hasDesk()) {
    if (!main.querySelector('.tabs')) render('<p class="loading" role="status">Загружаем кабинет…</p>');
    try {
      if (section === 'templates' && isAdmin()) {
        const [desk, templates] = await Promise.all([api('/desk'), api('/admin/templates')]);
        if (ticket !== visit) return;
        state.desk = desk;
        state.templates = templates;
        renderTemplates();
        scrollTop();
        return;
      }
      await refreshDesk();
      if (ticket !== visit) return;
      if (!section) renderOverview();
      else if (section === 'projects') renderDeskProjects();
      else if (section === 'project') renderProjectEditor(param === 'new' ? null : param);
      else if (section === 'jobs') renderDeskJobs();
      else if (section === 'job') renderJobEditor(param === 'new' ? null : param);
      else if (section === 'inbox') renderInbox(param);
      else if (section === 'entry') renderEntry(param);
      else if (section === 'employers' && isAdmin()) renderEmployers();
      else unavailable('Раздел не найден.', '#desk', 'В кабинет');
    } catch (error) {
      if (ticket === visit) unavailable(report(error), '#employer', 'Работодателям');
    }
  } else if (scope === 'desk') renderEmployer();
  else unavailable('Раздел не найден.');
  scrollTop();
}

function wait(milliseconds) {
  return new Promise(resolve => setTimeout(resolve, milliseconds));
}

async function allowMessages() {
  if (state.session.user?.reachable) return true;
  if (!telegram?.isVersionAtLeast?.('6.9') || !telegram.requestWriteAccess) return false;
  const allowed = await new Promise(resolve => {
    try { telegram.requestWriteAccess(resolve); }
    catch { resolve(false); }
  });
  if (!allowed) return false;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    state.session = await api('/session');
    if (state.session.user?.reachable) return true;
    await wait(600);
  }
  return false;
}

function openBot() {
  const url = state.session.botUrl;
  if (!url) return;
  if (telegram?.initData && telegram.openTelegramLink) telegram.openTelegramLink(url);
  else location.href = url;
}

async function changeSubscription(control, employerOnly = false) {
  control.disabled = true;
  try {
    if (!state.session.user) {
      location.href = state.session.appUrl;
      return;
    }
    const subscribed = !state.session.user.subscribed;
    if ((subscribed || employerOnly) && !await allowMessages()) {
      toast('Нажмите «Старт» в чате с ботом и вернитесь в мини‑апп.');
      openBot();
      return;
    }
    if (employerOnly) {
      toast('Уведомления о новых анкетах включены');
      renderOverview();
      return;
    }
    await api('/subscription', { method: 'POST', body: { subscribed } });
    state.session.user.subscribed = subscribed;
    renderCatalog();
    markNavigation(state.route);
    document.querySelector('#subscribe')?.focus({ preventScroll: true });
    toast(subscribed ? 'Уведомления о вакансиях включены' : 'Уведомления о вакансиях выключены');
  } catch (error) {
    toast(report(error));
  } finally {
    control.disabled = false;
  }
}

function startRoute() {
  const params = new URLSearchParams(location.search);
  const parameter = telegram?.initDataUnsafe?.start_param || params.get('tgWebAppStartParam') || (demo && params.get('start')) || '';
  if (/^job_[a-z0-9-]{1,48}$/.test(parameter)) return 'job/' + parameter.slice(4);
  if (/^app_\d+$/.test(parameter)) return 'desk/entry/' + parameter.slice(4);
  if (parameter === 'desk') return 'desk';
  if (parameter === 'desk_templates') return 'desk/templates';
  if (/^invite_[A-Za-z0-9_-]{20,40}$/.test(parameter)) return 'employer/invite/' + parameter.slice(7);
  return null;
}

function rememberRoute() {
  const explicit = /^#(?:catalog|notifications|application|job\/|employer|projects|desk)/.test(location.hash);
  if (!explicit) history.replaceState(null, '', '#' + (startRoute() || 'catalog'));
}

function renderDemoBar() {
  const bar = document.createElement('div');
  bar.className = 'shell demo-bar';
  bar.innerHTML = '<label for="demo-account">Локальный деморежим</label><select id="demo-account">' +
    [['candidate', 'Кандидат'], ['employer', 'Работодатель'], ['expired', 'Работодатель, доступ истёк'], ['admin', 'Администратор'], ['guest', 'Новый аккаунт']]
      .map(([key, label]) => option(key, label, demoAccount)).join('') + '</select>';
  document.querySelector('.footer').after(bar);
}

document.querySelector('#header-alert').addEventListener('click', () => {
  if (location.hash === '#notifications') document.querySelector('#notifications')?.scrollIntoView({ block: 'center' });
  else location.hash = 'notifications';
});

async function employerAction(control) {
  const form = control.form;
  const body = { action: control.dataset.employerAction };
  if (body.action === 'extend') body.days = Number(control.dataset.days);
  if (body.action === 'date') body.date = form.elements.date.value;
  if (body.action === 'block' && !await confirmAction('Ограничить доступ? Вакансии работодателя скроются из каталога, кабинет закроется.')) return;
  await withForm(form, async () => {
    await api('/admin/employers/' + form.dataset.employer, { method: 'POST', body });
    await refreshDesk();
    state.catalog = await api('/catalog');
    renderEmployers();
    toast({ extend: 'Доступ продлён', date: 'Дата доступа сохранена', block: 'Доступ ограничен', unblock: 'Доступ возвращён' }[body.action]);
  });
}

document.addEventListener('click', async event => {
  const edit = event.target.closest('[data-template-edit]');
  if (edit && telegram?.openTelegramLink && telegram.isVersionAtLeast?.('6.1')) {
    event.preventDefault();
    telegram.openTelegramLink(edit.href);
    return;
  }
  const control = event.target.closest('button');
  if (!control) return;
  if (control.id === 'refresh-templates' || control.dataset.templateAction) return updateTemplates(control);
  if (control.closest('#main') && control.dataset.filter) {
    state.filter = control.dataset.filter;
    renderCatalog(true);
  }
  if (control.dataset.inboxStatus) {
    state.inbox.status = control.dataset.inboxStatus;
    renderInbox();
    main.querySelector('[data-inbox-status="' + state.inbox.status + '"]')?.focus();
  }
  if (control.dataset.employerAction) employerAction(control);
  if (control.id === 'subscribe') changeSubscription(control);
  if (control.id === 'employer-alerts') changeSubscription(control, true);
  if (control.id === 'application-back') {
    collectApplication(control.form);
    state.application.step -= 1;
    renderApplication();
    scrollTop();
  }
  if (control.id === 'close-job') saveJob(control.form, 'closed', true);
  if (control.id === 'logo-remove') {
    state.draftLogo = '';
    updateLogoPreview(control.form);
  }
  if (control.id === 'delete-entry') {
    const form = control.form;
    if (!await confirmAction('Удалить анкету? Это действие нельзя отменить.')) return;
    await withForm(form, async () => {
      await api('/desk/applications/' + form.dataset.id, { method: 'DELETE' });
      toast('Анкета удалена');
      location.hash = 'desk/inbox';
    });
  }
  if (control.id === 'copy-invite') {
    const link = document.querySelector('#invite-link');
    link.focus();
    link.select();
    navigator.clipboard?.writeText(link.value).then(() => toast('Ссылка скопирована')).catch(() => {});
  }
});

document.addEventListener('change', async event => {
  const control = event.target;
  if (control.id === 'demo-account') {
    sessionStorage.setItem('sient-account', control.value);
    location.reload();
  }
  if (control.id === 'inbox-target') {
    state.inbox.target = control.value;
    renderInbox();
    main.querySelector('#inbox-target')?.focus();
  }
  if (control.id === 'logo-file' && control.files[0]) {
    const form = control.form;
    try {
      state.draftLogo = await readLogo(control.files[0]);
      updateLogoPreview(form);
      setError(form, '');
    } catch (error) {
      setError(form, error.message || 'Не удалось прочитать картинку.');
    }
    control.value = '';
  }
  if (control.form?.id === 'project-form' && (control.name === 'color' || control.name === 'name')) updateLogoPreview(control.form);
  if (control.form?.id !== 'application-form') return;
  if (control.name === 'target') {
    const general = control.value.startsWith('project-');
    const search = control.form.querySelector('[name="direction"][value="search"]');
    search.disabled = general;
    if (general) control.form.querySelector('[name="direction"][value="other"]').checked = true;
  }
  if (control.name === 'experience' && control.checked) {
    const noExperience = state.catalog.experience.at(-1);
    for (const checkbox of control.form.querySelectorAll('[name="experience"]')) {
      if (checkbox !== control && (checkbox.value === noExperience || control.value === noExperience)) checkbox.checked = false;
    }
    if (control.value === noExperience) control.form.elements.extraExperience.value = '';
  }
  if (control.name === 'extraExperience' && control.value.trim()) {
    [...control.form.querySelectorAll('[name="experience"]')].at(-1).checked = false;
  }
});

main.addEventListener('submit', event => {
  const form = event.target;
  const submitter = event.submitter;
  event.preventDefault();
  if (form.id === 'application-form') applicationNext(form);
  if (form.id === 'job-form') saveJob(form, submitter?.value || 'draft');
  if (form.id === 'project-form') withForm(form, async () => {
    const { key } = form.dataset;
    const body = { ...Object.fromEntries(new FormData(form)), logo: state.draftLogo };
    delete body['logo-file'];
    await api('/desk/projects' + (key ? '/' + key : ''), { method: key ? 'PUT' : 'POST', body });
    state.catalog = await api('/catalog');
    toast(key ? 'Проект сохранён' : 'Проект добавлен');
    location.hash = 'desk/projects';
  });
  if (form.id === 'entry-form') withForm(form, async () => {
    const values = Object.fromEntries(new FormData(form));
    await api('/desk/applications/' + form.dataset.id, { method: 'PUT', body: values });
    await refreshDesk();
    renderEntry(form.dataset.id);
    toast('Анкета сохранена');
  });
  if (form.id === 'accept-invite') withForm(form, async () => {
    const code = state.route.split('/').at(-1);
    await api('/invites/accept', { method: 'POST', body: { code } });
    state.session = await api('/session');
    location.hash = 'desk';
    if (!state.session.user.reachable && await allowMessages() && state.route === 'desk' && state.desk) renderOverview();
  });
  if (form.id === 'invite-form') withForm(form, async () => {
    const result = await api('/invites', { method: 'POST', body: Object.fromEntries(new FormData(form)) });
    const url = new URL(result.url, location.origin).href;
    form.querySelector('#invite-result').innerHTML = '<label class="field"><span>Приглашение для @' + escape(result.username) + ' на ' + count(result.days, DAYS) +
      '</span><input id="invite-link" readonly value="' + escape(url) + '"><small>Ссылка действует 7 дней. Срок доступа считается с момента активации.</small></label>' +
      '<div class="row-actions"><button type="button" class="btn ghost small" id="copy-invite">Скопировать ссылку</button></div>';
    form.elements.username.value = '';
    await refreshDesk();
  });
});

try {
  await loadTelegram();
  [state.catalog, state.session] = await Promise.all([api('/catalog'), api('/session')]);
  if (demo) renderDemoBar();
  rememberRoute();
  window.addEventListener('hashchange', navigate);
  await navigate();
} catch (error) {
  unavailable(report(error));
}
