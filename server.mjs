import { createServer } from 'node:http';
import { readFileSync, readdirSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { initialProjects, initialJobs, experience, workloads, directions, applicationStatuses, accessPeriods } from './catalog.mjs';
import { appLink, getConfig, sameValue, telegramApi, telegramUser } from './telegram.mjs';
import { connectDatabase } from './database.mjs';
import { createSheetsDatabase, SheetsError } from './sheets-database.mjs';
import { createTemplateEditor, TemplateError } from './notification-templates.mjs';

const demoUsers = {
  candidate: { id: 101, first_name: 'Анна', username: 'candidate_demo' },
  employer: { id: 102, first_name: 'Алексей', username: 'employer_demo' },
  expired: { id: 105, first_name: 'Игорь', username: 'expired_demo' },
  admin: { id: 103, first_name: 'Администратор', username: 'kemarp' },
  guest: { id: 104, first_name: 'Мария', username: 'guest_demo' },
};
const files = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/app.mjs': ['app.mjs', 'text/javascript; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8'],
  '/logo.png': ['logo.png', 'image/png'],
  '/favicon.ico': ['favicon.ico', 'image/x-icon'],
};
const DAY = 86400;
const statuses = ['draft', 'live', 'closed'];
const projectStatuses = ['live', 'hidden'];
const now = () => Math.floor(Date.now() / 1000);
const usernamePattern = /^[A-Za-z0-9_]{5,32}$/;
const logoPattern = /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/]+={0,2}$/;
const dateFormat = new Intl.DateTimeFormat('ru-RU', { day: 'numeric', month: 'long', timeZone: 'Europe/Moscow' });

class RequestError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function fail(status, message) {
  throw new RequestError(status, message);
}

function field(body, name, label, min, max) {
  const value = typeof body[name] === 'string' ? body[name].trim() : '';
  if (value.length < min) fail(400, 'Заполните поле «' + label + '».');
  if (value.length > max) fail(400, 'Сократите поле «' + label + '» до ' + max + ' символов.');
  return value;
}

function choose(value, options, message) {
  if (!options.includes(value)) fail(400, message);
  return value;
}

async function readJson(request) {
  let raw = request.body;
  if (raw && typeof raw === 'object' && !Buffer.isBuffer(raw)) raw = JSON.stringify(raw);
  if (typeof raw === 'string' || Buffer.isBuffer(raw)) {
    if (Buffer.byteLength(raw) > 400000) fail(413, 'Слишком большой запрос. Уменьшите логотип.');
    return parseJson(raw);
  }
  let size = 0;
  const chunks = [];
  for await (const chunk of request) {
    size += chunk.length;
    if (size > 400000) {
      request.resume();
      fail(413, 'Слишком большой запрос. Уменьшите логотип.');
    }
    chunks.push(chunk);
  }
  return parseJson(Buffer.concat(chunks));
}

function parseJson(raw) {
  let result;
  try {
    result = JSON.parse(raw.toString());
  } catch {
    fail(400, 'Не удалось прочитать запрос.');
  }
  if (!result || typeof result !== 'object' || Array.isArray(result)) fail(400, 'Ожидался объект JSON.');
  return result;
}

function json(response, payload, status = 200) {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  response.end(JSON.stringify(payload));
}

async function addColumn(db, table, definition) {
  const name = definition.split(' ')[0];
  const exists = (await db.prepare('PRAGMA table_info(' + table + ')').all()).some(column => column.name === name);
  if (!exists) await db.prepare('ALTER TABLE ' + table + ' ADD COLUMN ' + definition).run();
}

async function migrateCatalog(db, config) {
  await db.exec(`
    CREATE TABLE IF NOT EXISTS people (
      id INTEGER PRIMARY KEY, username TEXT, name TEXT NOT NULL,
      reachable INTEGER NOT NULL DEFAULT 0, subscribed INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS employers (
      id INTEGER PRIMARY KEY REFERENCES people(id), created INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS invites (
      code TEXT PRIMARY KEY, username TEXT NOT NULL, expires INTEGER NOT NULL,
      used_by INTEGER REFERENCES people(id)
    );
    CREATE TABLE IF NOT EXISTS projects (
      key TEXT PRIMARY KEY, owner INTEGER NOT NULL, name TEXT NOT NULL, site TEXT NOT NULL DEFAULT '',
      description TEXT NOT NULL, overview TEXT NOT NULL, cooperation TEXT NOT NULL DEFAULT '',
      logo TEXT, color TEXT NOT NULL DEFAULT '#2a2d38', status TEXT NOT NULL DEFAULT 'live',
      created INTEGER NOT NULL, position INTEGER NOT NULL DEFAULT 100
    );
    CREATE TABLE IF NOT EXISTS jobs (
      slug TEXT PRIMARY KEY, owner INTEGER NOT NULL, project TEXT NOT NULL,
      title TEXT NOT NULL, summary TEXT NOT NULL, duties TEXT NOT NULL,
      pay TEXT NOT NULL, pay_note TEXT NOT NULL, status TEXT NOT NULL,
      created INTEGER NOT NULL, published INTEGER
    );
    CREATE TABLE IF NOT EXISTS applications (
      id INTEGER PRIMARY KEY, candidate INTEGER NOT NULL REFERENCES people(id),
      target TEXT NOT NULL, slug TEXT REFERENCES jobs(slug), owner INTEGER NOT NULL,
      project TEXT NOT NULL, answers TEXT NOT NULL, created INTEGER NOT NULL,
      UNIQUE (candidate, target)
    );
    CREATE INDEX IF NOT EXISTS inbox_owner ON applications(owner, created DESC);
    CREATE TABLE IF NOT EXISTS notifications (
      id INTEGER PRIMARY KEY, recipient INTEGER NOT NULL, kind TEXT NOT NULL,
      event TEXT NOT NULL, text TEXT NOT NULL, parameter TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0, due INTEGER NOT NULL, sent INTEGER, claim TEXT, claimed_until INTEGER,
      UNIQUE (recipient, kind, event)
    );
    CREATE INDEX IF NOT EXISTS notifications_due ON notifications(due) WHERE sent IS NULL;
    CREATE TABLE IF NOT EXISTS telegram_updates (id INTEGER PRIMARY KEY, received INTEGER NOT NULL);
  `);
  await db.transaction(async () => {
    if ((await db.prepare('PRAGMA user_version').get()).user_version >= 1) return;
    await addColumn(db, 'people', 'created INTEGER');
    await addColumn(db, 'employers', 'expires INTEGER');
    await addColumn(db, 'employers', 'blocked INTEGER NOT NULL DEFAULT 0');
    await addColumn(db, 'invites', 'days INTEGER NOT NULL DEFAULT 30');
    await addColumn(db, 'invites', 'created INTEGER');
    await addColumn(db, 'applications', "status TEXT NOT NULL DEFAULT 'new'");
    await addColumn(db, 'applications', "note TEXT NOT NULL DEFAULT ''");
    await addColumn(db, 'applications', 'updated INTEGER');
    await addColumn(db, 'notifications', 'claim TEXT');
    await addColumn(db, 'notifications', 'claimed_until INTEGER');

    const created = now();
    const seedProject = db.prepare(`
      INSERT OR IGNORE INTO projects (key, owner, name, site, description, overview, cooperation, logo, color, status, created, position)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'live', ?, ?)
    `);
    for (const [index, item] of initialProjects.entries()) {
      await seedProject.run(item.key, config.admin, item.name, item.site, item.description,
        item.overview, item.cooperation, item.logo, item.color, created, index);
    }
    const seed = db.prepare(`INSERT OR IGNORE INTO jobs VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'live', ?, ?)`);
    for (const [index, job] of initialJobs.entries()) {
      await seed.run(job.slug, config.admin, job.project, job.title, job.summary, job.duties,
        job.pay, job.payNote, created - index, created - index);
    }
    await db.prepare('PRAGMA user_version = 1').run();
  });
}

export async function openDatabase(config) {
  const db = await connectDatabase(config);
  const version = (await db.prepare('PRAGMA user_version').get()).user_version;
  if (version >= 2) return db;
  if (version === 0) await migrateCatalog(db, config);
  await db.transaction(async () => {
    if ((await db.prepare('PRAGMA user_version').get()).user_version >= 2) return;
    await addColumn(db, 'notifications', 'entities TEXT');
    await db.prepare(`
      CREATE TABLE IF NOT EXISTS notification_templates (
        kind TEXT PRIMARY KEY, text TEXT NOT NULL, entities TEXT NOT NULL, updated INTEGER NOT NULL
      )
    `).run();
    await db.prepare(`
      CREATE TABLE IF NOT EXISTS notification_template_drafts (
        kind TEXT PRIMARY KEY, text TEXT NOT NULL, entities TEXT NOT NULL, revision TEXT NOT NULL, tested_at INTEGER
      )
    `).run();
    await db.prepare(`
      CREATE TABLE IF NOT EXISTS notification_template_sessions (
        admin INTEGER PRIMARY KEY, kind TEXT NOT NULL, expires INTEGER NOT NULL
      )
    `).run();
    await db.prepare('PRAGMA user_version = 2').run();
  });
  return db;
}

async function appDatabase(config) {
  if (!config.sheetsUrl) return openDatabase(config);
  const source = await openDatabase({ ...config, database: ':memory:' });
  try {
    return await createSheetsDatabase(config, source);
  } finally {
    source.close();
  }
}

export async function createApp(config, callTelegram = telegramApi) {
  const db = await appDatabase(config);
  const templates = createTemplateEditor({ db, config, callTelegram });
  const getPerson = db.prepare('SELECT * FROM people WHERE id = ?');
  const getJob = db.prepare('SELECT * FROM jobs WHERE slug = ?');
  const getProject = db.prepare('SELECT * FROM projects WHERE key = ?');
  const getEmployer = db.prepare('SELECT * FROM employers WHERE id = ?');
  const getApplication = db.prepare('SELECT * FROM applications WHERE id = ?');
  const findInvite = db.prepare('SELECT * FROM invites WHERE code = ?');
  const enqueue = db.prepare(`
    INSERT OR IGNORE INTO notifications (recipient, kind, event, text, parameter, due, entities)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `);
  // Владелец показывается в каталоге, если это администратор или работодатель с действующим доступом.
  const visibleOwner = column => `(${column} = :admin OR ${column} IN (
    SELECT id FROM employers WHERE blocked = 0 AND (expires IS NULL OR expires > :now)))`;

  const transaction = db.transaction;

  async function remember(user, reachable = false) {
    const name = [user.first_name, user.last_name].filter(Boolean).join(' ').slice(0, 120);
    await db.prepare(`
      INSERT INTO people (id, username, name, reachable, created) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET username = excluded.username, name = excluded.name,
        reachable = MAX(people.reachable, excluded.reachable), created = COALESCE(people.created, excluded.created)
    `).run(user.id, user.username || null, name, Number(reachable), now());
  }

  function accessOf(employer) {
    if (!employer) return null;
    const active = !employer.blocked && (!employer.expires || employer.expires > now());
    return { active, blocked: Boolean(employer.blocked), expires: employer.expires ?? null, since: employer.created };
  }

  async function actor(request) {
    const user = config.demo
      ? demoUsers[request.headers['x-demo-user']] || demoUsers.candidate
      : telegramUser(request.headers['x-telegram-init-data'], config.token);
    if (!user) return null;
    await remember(user, config.demo || user.allows_write_to_pm === true);
    const person = await getPerson.get(user.id);
    const access = user.id === config.admin ? null : accessOf(await getEmployer.get(user.id));
    const role = user.id === config.admin ? 'admin' : access?.active ? 'employer' : 'candidate';
    return { ...person, role, access };
  }

  function requireActor(user, employer = false) {
    if (!user) fail(401, 'Откройте SIENT SEARCH в Telegram, чтобы продолжить.');
    if (employer && user.role === 'candidate') {
      if (user.access?.blocked) fail(403, 'Доступ к кабинету ограничен. Напишите @kemarp.');
      if (user.access) fail(403, 'Срок доступа к кабинету закончился. Чтобы продлить его, напишите @kemarp.');
      fail(403, 'Для кабинета необходимо приглашение от @kemarp.');
    }
    return user;
  }

  function requireAdmin(user) {
    if (requireActor(user).role !== 'admin') fail(403, 'Действие доступно администратору.');
  }

  const canEdit = (user, owner) => user.role === 'admin' || owner === user.id;

  async function ownedJob(slug, user) {
    const job = await getJob.get(slug);
    if (!job || !canEdit(user, job.owner)) fail(404, 'Вакансия не найдена.');
    return job;
  }

  async function ownedProject(key, user) {
    const project = await getProject.get(key);
    if (!project || !canEdit(user, project.owner)) fail(404, 'Проект не найден.');
    return project;
  }

  async function ownedApplication(id, user) {
    const entry = await getApplication.get(id);
    if (!entry || !canEdit(user, entry.owner)) fail(404, 'Анкета не найдена.');
    return entry;
  }

  function session(user) {
    return {
      user: user && {
        name: user.name, username: user.username, role: user.role, access: user.access,
        reachable: Boolean(user.reachable), subscribed: Boolean(user.subscribed),
      },
      botUrl: config.demo ? null : 'https://t.me/' + config.bot,
      appUrl: appLink(config),
    };
  }

  async function catalog() {
    const scope = { admin: config.admin, now: now() };
    const projects = await db.prepare(`
      SELECT key, name, site, description, overview, cooperation, logo, color FROM projects
      WHERE status = 'live' AND ${visibleOwner('owner')} ORDER BY position, created, key
    `).all(scope);
    const keys = new Set(projects.map(item => item.key));
    const jobs = await db.prepare(`
      SELECT slug, project, title, summary, duties, pay, pay_note AS payNote FROM jobs
      WHERE status = 'live' AND ${visibleOwner('owner')} ORDER BY published DESC, slug
    `).all(scope);
    return { projects, jobs: jobs.filter(item => keys.has(item.project)), directions, experience, workloads };
  }

  async function availableOwner(owner) {
    return owner === config.admin || Boolean(accessOf(await getEmployer.get(owner))?.active);
  }

  async function publicJob(slug) {
    const job = await getJob.get(slug);
    if (!job || job.status !== 'live' || !await availableOwner(job.owner)) return null;
    const project = await getProject.get(job.project);
    return project?.status === 'live' && await availableOwner(project.owner) ? job : null;
  }

  async function createApplication(user, body) {
    const slug = field(body, 'slug', 'Вакансия', 0, 48);
    const direction = choose(body.direction, Object.keys(directions), 'Выберите направление.');
    if (!slug && direction !== 'other') fail(400, 'Выберите вакансию для отклика.');
    const selected = Array.isArray(body.experience) ? [...new Set(body.experience)] : [];
    if (selected.some(value => !experience.includes(value))) fail(400, 'Проверьте варианты опыта.');
    const extraExperience = field(body, 'extraExperience', 'Другой опыт', 0, 160);
    if (!selected.length && !extraExperience) fail(400, 'Укажите опыт или выберите «Пока нет опыта».');
    if (selected.includes(experience.at(-1)) && (selected.length > 1 || extraExperience)) fail(400, 'Уточните, какой опыт вы хотите указать.');
    const workload = choose(body.workload, workloads, 'Укажите, сколько времени готовы уделять проекту.');
    const answers = {
      name: field(body, 'name', 'Имя', 1, 100), contact: field(body, 'contact', 'Контакт', 3, 160),
      direction: directions[direction], experience: selected, extraExperience,
      skills: field(body, 'skills', 'Навыки', 1, 2000), example: field(body, 'example', 'Пример', 0, 2000),
      workload, idea: field(body, 'idea', 'Предложение', direction === 'other' ? 1 : 0, 2500),
      portfolio: field(body, 'portfolio', 'Ссылка на работу', 0, 400),
    };
    return transaction(async () => {
      const job = slug ? await publicJob(slug) : null;
      if (slug && !job) fail(404, 'Вакансия закрыта или больше недоступна.');
      const projectKey = job?.project || field(body, 'project', 'Проект', 1, 48);
      const project = await getProject.get(projectKey);
      if (!project || project.status !== 'live' || !await availableOwner(project.owner)) fail(400, 'Выберите проект.');
      const owner = job?.owner ?? project.owner;
      const target = job ? 'job:' + slug : 'project:' + projectKey;
      const existing = await db.prepare('SELECT id FROM applications WHERE candidate = ? AND target = ?').get(user.id, target);
      if (existing) return { id: existing.id, duplicate: true };
      const inserted = await db.prepare(`
        INSERT INTO applications (candidate, target, slug, owner, project, answers, created, status, note)
        VALUES (?, ?, ?, ?, ?, ?, ?, 'new', '')
      `).run(user.id, target, slug || null, owner, projectKey, JSON.stringify(answers), now());
      const id = Number(inserted.lastInsertRowid);
      const message = await templates.format('application', {
        проект: project.name, вакансия: job?.title ?? 'предложение о сотрудничестве',
      });
      const payload = ['application', String(id), message.text, 'app_' + id, now(), JSON.stringify(message.entities)];
      await enqueue.run(owner, ...payload);
      if (owner !== config.admin) await enqueue.run(config.admin, ...payload);
      return { id, duplicate: false };
    });
  }

  function saveProject(user, body, key = null) {
    const name = field(body, 'name', 'Название проекта', 2, 60);
    const site = field(body, 'site', 'Сайт', 0, 120).replace(/^https?:\/\//i, '').replace(/\/$/, '');
    if (site && !/^[\p{L}\p{N}.-]+\.[\p{L}]{2,}(\/\S*)?$/u.test(site)) fail(400, 'Проверьте адрес сайта, например sient.ru.');
    const description = field(body, 'description', 'Чем занимается проект', 2, 80);
    const overview = field(body, 'overview', 'О проекте', 2, 700);
    const cooperation = field(body, 'cooperation', 'Как присоединиться', 0, 700);
    const color = typeof body.color === 'string' && /^#[0-9a-f]{6}$/i.test(body.color) ? body.color.toLowerCase() : '#2a2d38';
    const status = choose(body.status, projectStatuses, 'Укажите, показывать ли проект в каталоге.');
    return transaction(async () => {
      const previous = key ? await ownedProject(key, user) : null;
      let logo = previous?.logo ?? null;
      if (body.logo === '') logo = null;
      else if (typeof body.logo === 'string' && body.logo !== previous?.logo) {
        if (!logoPattern.test(body.logo) || body.logo.length > 300000) fail(400, 'Загрузите логотип в PNG, JPG или WebP до 200 КБ.');
        logo = body.logo;
      }
      const id = key || randomBytes(6).toString('hex');
      await db.prepare(`
        INSERT INTO projects (key, owner, name, site, description, overview, cooperation, logo, color, status, created)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(key) DO UPDATE SET name = excluded.name, site = excluded.site, description = excluded.description,
          overview = excluded.overview, cooperation = excluded.cooperation, logo = excluded.logo,
          color = excluded.color, status = excluded.status
      `).run(id, previous?.owner ?? user.id, name, site, description, overview, cooperation, logo, color, status, previous?.created ?? now());
      return { key: id };
    });
  }

  function saveJob(user, body, slug = null) {
    if (typeof body.project !== 'string' || !body.project) fail(400, 'Выберите проект.');
    const title = field(body, 'title', 'Название вакансии', 2, 110);
    const summary = field(body, 'summary', 'Краткое описание', 2, 230);
    const duties = field(body, 'duties', 'Задачи', 2, 2500);
    const pay = field(body, 'pay', 'Оплата', 2, 100);
    const payNote = field(body, 'payNote', 'Подробности оплаты', 0, 1000);
    const status = choose(body.status, statuses, 'Укажите статус вакансии.');

    return transaction(async () => {
      const project = await ownedProject(body.project, user);
      const previous = slug ? await ownedJob(slug, user) : null;
      if (previous?.published && previous.project !== project.key) fail(400, 'Проект опубликованной вакансии уже закреплён.');
      const owner = previous?.owner ?? (user.role === 'admin' ? project.owner : user.id);
      if (user.role !== 'admin' && project.owner !== user.id) fail(403, 'Выберите один из своих проектов.');
      const id = slug || randomBytes(9).toString('hex');
      const created = previous?.created ?? now();
      const published = previous?.published ?? (status === 'live' ? now() : null);
      await db.prepare(`
        INSERT INTO jobs VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(slug) DO UPDATE SET project = excluded.project, title = excluded.title, summary = excluded.summary,
          duties = excluded.duties, pay = excluded.pay, pay_note = excluded.pay_note, status = excluded.status, published = excluded.published
      `).run(id, owner, project.key, title, summary, duties, pay, payNote, status, created, published);
      if (status === 'live' && !previous?.published) {
        const message = await templates.format('vacancy', { проект: project.name, вакансия: title, оплата: pay });
        await db.prepare(`
          INSERT OR IGNORE INTO notifications (recipient, kind, event, text, parameter, due, entities)
          SELECT id, 'vacancy', ?, ?, ?, ?, ? FROM people WHERE subscribed = 1
        `).run(id, message.text, 'job_' + id, now(), JSON.stringify(message.entities));
      }
      return { slug: id, status };
    });
  }

  async function updateApplication(user, id, body) {
    const entry = await ownedApplication(id, user);
    const status = choose(body.status, Object.keys(applicationStatuses), 'Выберите статус анкеты.');
    const note = field(body, 'note', 'Заметка', 0, 1500);
    await db.prepare('UPDATE applications SET status = ?, note = ?, updated = ? WHERE id = ?').run(status, note, now(), entry.id);
    return { id: entry.id, status, note };
  }

  function activateInvite(user, code) {
    return transaction(async () => {
      const invite = await findInvite.get(code);
      if (!invite || invite.expires < now() || (invite.used_by && invite.used_by !== user.id)) fail(404, 'Приглашение истекло или уже использовано.');
      if (invite.username !== user.username?.toLowerCase()) fail(403, 'Приглашение отправлено на другой Telegram-аккаунт.');
      if (invite.used_by === user.id) return { activated: true };
      const current = await getEmployer.get(user.id);
      const start = Math.max(now(), current?.expires ?? 0);
      const expires = start + invite.days * DAY;
      await db.prepare(`
        INSERT INTO employers (id, created, expires, blocked) VALUES (?, ?, ?, 0)
        ON CONFLICT(id) DO UPDATE SET expires = excluded.expires, blocked = 0
      `).run(user.id, now(), expires);
      await db.prepare('UPDATE invites SET used_by = ? WHERE code = ?').run(user.id, code);
      return { activated: true, expires };
    });
  }

  function manageEmployer(id, body) {
    const action = choose(body.action, ['extend', 'date', 'unlimited', 'block', 'unblock'], 'Неизвестное действие.');
    return transaction(async () => {
      const employer = await getEmployer.get(id);
      if (!employer) fail(404, 'Работодатель не найден.');
      let expires = employer.expires;
      let blocked = employer.blocked;
      if (action === 'extend') {
        const days = Number(body.days);
        if (!Number.isInteger(days) || days < 1 || days > 730) fail(400, 'Укажите срок от 1 до 730 дней.');
        expires = Math.max(now(), employer.expires ?? now()) + days * DAY;
      }
      if (action === 'date') {
        expires = typeof body.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(body.date) ?
          Date.parse(body.date + 'T23:59:59+03:00') / 1000 : NaN;
        if (!Number.isFinite(expires) || expires <= now()) fail(400, 'Выберите дату в будущем.');
      }
      if (action === 'unlimited') expires = null;
      if (action === 'block') blocked = 1;
      if (action === 'unblock') blocked = 0;
      await db.prepare('UPDATE employers SET expires = ?, blocked = ? WHERE id = ?').run(expires, blocked, id);
      return accessOf({ ...employer, expires, blocked });
    });
  }

  async function statistics() {
    const t = now();
    const days = 14;
    const start = Math.floor((t + 3 * 3600) / DAY) * DAY - 3 * 3600 - (days - 1) * DAY;
    const [people, employers, jobs, applications, daily, projects] = await Promise.all([
      db.prepare('SELECT COUNT(*) AS people, COUNT(*) FILTER (WHERE subscribed = 1) AS subscribers FROM people').get(),
      db.prepare(`SELECT COUNT(*) FILTER (WHERE blocked = 0 AND (expires IS NULL OR expires > :now)) AS active,
        COUNT(*) FILTER (WHERE blocked = 0 AND expires <= :now) AS expired,
        COUNT(*) FILTER (WHERE blocked = 1) AS blocked,
        COUNT(*) FILTER (WHERE blocked = 0 AND expires > :now AND expires <= :soon) AS soon FROM employers
      `).get({ now: t, soon: t + 7 * DAY }),
      db.prepare('SELECT status, COUNT(*) AS count FROM jobs GROUP BY status').all(),
      db.prepare(`SELECT COUNT(*) AS total, COUNT(*) FILTER (WHERE status = 'new') AS fresh,
        COUNT(*) FILTER (WHERE created >= :week) AS week,
        COUNT(*) FILTER (WHERE created >= :previous AND created < :week) AS previousWeek FROM applications
      `).get({ week: t - 7 * DAY, previous: t - 14 * DAY }),
      db.prepare(`
        SELECT CAST((created - :start) / 86400 AS INTEGER) AS day, COUNT(*) AS count FROM applications
        WHERE created >= :start GROUP BY day
      `).all({ start }),
      db.prepare(`
        SELECT key, name, logo, color,
          (SELECT COUNT(*) FROM jobs WHERE project = projects.key AND status = 'live') AS live,
          (SELECT COUNT(*) FROM applications WHERE project = projects.key) AS applications
        FROM projects ORDER BY applications DESC, position, created
      `).all(),
    ]);
    const counts = new Map(daily.map(row => [row.day, row.count]));
    const jobCounts = new Map(jobs.map(row => [row.status, row.count]));
    return {
      ...people, employers, applications, projects,
      jobs: Object.fromEntries(statuses.map(status => [status, jobCounts.get(status) ?? 0])),
      daily: Array.from({ length: days }, (_, index) => ({ day: start + index * DAY, count: counts.get(index) || 0 })),
    };
  }

  async function desk(user) {
    const admin = user.role === 'admin';
    const where = admin ? '1 = 1' : 'x.owner = :me';
    const scope = admin ? {} : { me: user.id };
    const [projects, jobs, entries] = await Promise.all([db.prepare(`
      SELECT x.key, x.owner, x.name, x.site, x.description, x.overview, x.cooperation, x.logo, x.color, x.status, x.created,
        p.username AS ownerUsername, p.name AS ownerName,
        (SELECT COUNT(*) FROM jobs WHERE project = x.key AND status = 'live') AS live,
        (SELECT COUNT(*) FROM applications WHERE project = x.key) AS count
      FROM projects x LEFT JOIN people p ON p.id = x.owner WHERE ${where} ORDER BY x.position, x.created, x.key
    `).all(scope), db.prepare(`
      SELECT x.slug, x.owner, x.project, x.title, x.summary, x.duties, x.pay, x.pay_note AS payNote, x.status, x.published, x.created,
        p.username AS ownerUsername, p.name AS ownerName,
        (SELECT COUNT(*) FROM applications WHERE slug = x.slug) AS count,
        (SELECT COUNT(*) FROM applications WHERE slug = x.slug AND status = 'new') AS fresh
      FROM jobs x LEFT JOIN people p ON p.id = x.owner WHERE ${where} ORDER BY x.created DESC, x.slug
    `).all(scope), db.prepare(`
      SELECT x.id, x.slug, x.project, x.answers, x.created, x.status, x.note, x.updated, x.owner, jobs.title
      FROM applications x LEFT JOIN jobs ON jobs.slug = x.slug
      WHERE ${where} ORDER BY x.created DESC, x.id DESC
    `).all(scope)]);
    const applications = entries.map(item => ({ ...item, answers: JSON.parse(item.answers) }));
    const result = { projects, jobs, applications, access: user.access, statuses: applicationStatuses };
    if (admin) {
      [result.employers, result.invites, result.stats] = await Promise.all([db.prepare(`
        SELECT e.id, e.created, e.expires, e.blocked, p.username, p.name,
          (SELECT COUNT(*) FROM projects WHERE owner = e.id) AS projects,
          (SELECT COUNT(*) FROM jobs WHERE owner = e.id AND status = 'live') AS live,
          (SELECT COUNT(*) FROM applications WHERE owner = e.id) AS applications
        FROM employers e JOIN people p ON p.id = e.id ORDER BY e.blocked, COALESCE(e.expires, 9e15), e.created DESC
      `).all(), db.prepare('SELECT username, expires, days FROM invites WHERE used_by IS NULL AND expires > ? ORDER BY expires DESC').all(now()),
      statistics()]);
      result.periods = accessPeriods;
    }
    return result;
  }

  async function handleUpdate(update) {
    if (!Number.isSafeInteger(update.update_id)) return;
    const reply = await transaction(async () => {
      const inserted = await db.prepare('INSERT OR IGNORE INTO telegram_updates VALUES (?, ?)').run(update.update_id, now());
      if (!inserted.changes) return;
      if (update.callback_query) return templates.receiveCallback(update.callback_query);
      const message = update.message;
      const membership = update.my_chat_member;
      if (membership?.chat?.type === 'private' && ['kicked', 'member'].includes(membership.new_chat_member?.status)) {
        const blocked = membership.new_chat_member.status === 'kicked';
        await db.prepare('UPDATE people SET reachable = ?, subscribed = CASE WHEN ? THEN 0 ELSE subscribed END WHERE id = ?')
          .run(Number(!blocked), Number(blocked), membership.chat.id);
      }
      if (message?.chat?.type !== 'private' || !message.from?.id) return;
      await remember(message.from, true);
      if (typeof message.text !== 'string') return;
      const templateReply = await templates.receiveMessage(message);
      if (templateReply) return templateReply;
      const command = message.text.trim().split(/\s+/)[0].split('@')[0];
      if (command === '/start') {
        await enqueue.run(message.from.id, 'welcome', String(update.update_id),
          'Добро пожаловать в SIENT SEARCH. Откройте мини‑апп, чтобы посмотреть вакансии и включить уведомления.', '', now(), null);
      }
      if (command === '/stop') {
        await db.prepare('UPDATE people SET subscribed = 0 WHERE id = ?').run(message.from.id);
        await enqueue.run(message.from.id, 'stop', String(update.update_id),
          'Уведомления о новых вакансиях выключены.', '', now(), null);
      }
    });
    if (reply) {
      try {
        await reply();
      } catch (error) {
        console.error('Ответ редактора шаблонов:', error.code || error.name);
      }
    }
  }

  // За три дня до конца доступа работодатель получает одно напоминание на каждую дату окончания.
  let expiryChecked = 0;
  async function remindExpiring() {
    if (now() - expiryChecked < 600) return;
    expiryChecked = now();
    try {
      await transaction(async () => {
        const rows = await db.prepare(`
          SELECT e.id, e.expires FROM employers e WHERE e.blocked = 0 AND e.expires > ? AND e.expires <= ?
            AND NOT EXISTS (SELECT 1 FROM notifications n WHERE n.recipient = e.id AND n.kind = 'expiry' AND n.event = CAST(e.expires AS TEXT))
          ORDER BY e.expires LIMIT 100
        `).all(now(), now() + 3 * DAY);
        for (const row of rows) {
          const message = await templates.format('expiry', { дата: dateFormat.format(new Date(row.expires * 1000)) });
          await enqueue.run(row.id, 'expiry', String(row.expires), message.text, 'desk', now(), JSON.stringify(message.entities));
        }
      });
    } catch (error) {
      expiryChecked = 0;
      throw error;
    }
  }

  async function sendNotifications({ reminders = true } = {}) {
    if (reminders) await remindExpiring();
    const claim = randomBytes(16).toString('hex');
    const time = now();
    const pending = await db.prepare(`
      UPDATE notifications SET claim = :claim, claimed_until = :lease
      WHERE id IN (
        SELECT n.id FROM notifications n JOIN people p ON p.id = n.recipient
        WHERE n.sent IS NULL AND n.due <= :now AND (n.claimed_until IS NULL OR n.claimed_until <= :now)
          AND (p.reachable = 1 OR (n.kind = 'vacancy' AND p.subscribed = 0))
        ORDER BY n.due, n.id LIMIT 20
      ) RETURNING *
    `).all({ claim, now: time, lease: time + 120 });
    if (!pending.length) return;
    const markSent = db.prepare('UPDATE notifications SET sent = ?, claim = NULL, claimed_until = NULL WHERE id = ? AND claim = ?');
    const retry = db.prepare('UPDATE notifications SET attempts = attempts + 1, due = ? WHERE id = ? AND claim = ?');
    const release = db.prepare('UPDATE notifications SET claim = NULL, claimed_until = NULL WHERE claim = ?');
    const unreachable = db.prepare('UPDATE people SET reachable = 0 WHERE id = ?');
    const updates = [];
    const unreachableRecipients = new Set();
    const deadline = Date.now() + 25000;
    try {
      for (const item of pending.sort((a, b) => a.due - b.due || a.id - b.id)) {
        if (Date.now() >= deadline) break;
        if (unreachableRecipients.has(item.recipient)) continue;
        const person = await getPerson.get(item.recipient);
        if (item.kind === 'vacancy' && (!person?.subscribed || !await publicJob(item.event))) {
          updates.push([markSent, now(), item.id, claim]);
          continue;
        }
        if (!person?.reachable) continue;
        if (item.kind === 'expiry') {
          const access = accessOf(await getEmployer.get(item.recipient));
          if (!access?.active || String(access.expires) !== item.event) {
            updates.push([markSent, now(), item.id, claim]);
            continue;
          }
        }
        try {
          const label = { vacancy: 'Открыть вакансию', application: 'Открыть анкету', welcome: 'Открыть мини‑апп', expiry: 'Открыть кабинет' }[item.kind];
          if (!config.demo) {
            const entities = item.entities ? JSON.parse(item.entities) : [];
            const payload = {
              chat_id: item.recipient, text: item.text,
              ...(entities.length > 0 && { entities }),
              ...(label && { reply_markup: { inline_keyboard: [[{ text: label, url: appLink(config, item.parameter) }]] } }),
            };
            try {
              await callTelegram(config, 'sendMessage', payload);
            } catch (error) {
              const fallbackEntities = entities.filter(entity => entity.type !== 'custom_emoji');
              if (error.code !== 400 || fallbackEntities.length === entities.length) throw error;
              await callTelegram(config, 'sendMessage', { ...payload, entities: fallbackEntities });
            }
          }
          updates.push([markSent, now(), item.id, claim]);
        } catch (error) {
          if (error.code === 403) {
            unreachableRecipients.add(item.recipient);
            updates.push([unreachable, item.recipient]);
            continue;
          }
          const delay = error.retryAfter || Math.min(3600, 10 * 2 ** Math.min(item.attempts, 8));
          updates.push([retry, now() + delay, item.id, claim]);
          if (error.code === 429) break;
        }
      }
    } finally {
      await transaction(async () => {
        for (const [operation, ...args] of updates) await operation.run(...args);
        await release.run(claim);
      });
    }
  }

  if (config.demo) {
    for (const user of Object.values(demoUsers)) await remember(user, true);
    await db.prepare('INSERT OR IGNORE INTO employers (id, created, expires) VALUES (?, ?, ?)').run(demoUsers.employer.id, now(), now() + 23 * DAY);
    await db.prepare('INSERT OR IGNORE INTO employers (id, created, expires) VALUES (?, ?, ?)').run(demoUsers.expired.id, now() - 31 * DAY, now() - DAY);
  }

  const assetFiles = config.serverless ? { '/': files['/'] } : { ...files };
  if (!config.serverless) {
    for (const folder of ['logos', 'fonts']) {
      for (const name of readdirSync(new URL('./public/' + folder + '/', import.meta.url))) {
        const type = name.endsWith('.png') ? 'image/png' : name.endsWith('.woff2') ? 'font/woff2' : null;
        if (type) assetFiles['/' + folder + '/' + name] = [folder + '/' + name, type];
      }
    }
  }
  const assets = Object.fromEntries(Object.entries(assetFiles).map(([path, [filename, type]]) => {
    const buffer = path === '/' ? readFileSync(new URL('./public/index.html', import.meta.url)) :
      readFileSync(new URL('./public/' + filename, import.meta.url));
    const content = path === '/' && config.demo ? buffer.toString().replace('data-demo="false"', 'data-demo="true"') : buffer;
    return [path, { content, type }];
  }));

  async function handler(request, response) {
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Referrer-Policy', 'no-referrer');
    response.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self' https://telegram.org; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'");
    try {
      const { pathname: path } = new URL(request.url, 'http://localhost');
      const method = request.method;
      const asset = assets[path];
      if (Object.hasOwn(assets, path) && ['GET', 'HEAD'].includes(method)) {
        const cache = path.startsWith('/fonts/') || path.startsWith('/logos/') ? 'public, max-age=604800' : 'no-cache';
        response.writeHead(200, { 'content-type': asset.type, 'cache-control': cache });
        response.end(method === 'HEAD' ? undefined : asset.content);
        return;
      }
      if (path === '/api/internal/notifications' && method === 'GET') {
        if (!config.cronSecret || !sameValue(request.headers.authorization, 'Bearer ' + config.cronSecret)) {
          fail(401, 'Доступ запрещён.');
        }
        await sendNotifications();
        return json(response, { ok: true });
      }
      if (path === '/telegram/webhook' && method === 'POST' && !config.demo) {
        if (!sameValue(request.headers['x-telegram-bot-api-secret-token'], config.webhookSecret)) fail(403, 'Доступ запрещён.');
        await handleUpdate(await readJson(request));
        return json(response, { ok: true });
      }
      if (method === 'GET' && path === '/api/catalog') return json(response, await catalog());
      if (!path.startsWith('/api/')) fail(404, 'Страница не найдена.');
      const user = await actor(request);
      if (method === 'GET' && path === '/api/session') return json(response, session(user));
      if (method === 'POST' && path === '/api/subscription') {
        requireActor(user);
        const { subscribed } = await readJson(request);
        if (typeof subscribed !== 'boolean') fail(400, 'Укажите настройку уведомлений.');
        if (subscribed && !(await getPerson.get(user.id)).reachable) fail(409, 'Разрешите боту отправлять личные сообщения.');
        await db.prepare('UPDATE people SET subscribed = ? WHERE id = ?').run(Number(subscribed), user.id);
        return json(response, { subscribed });
      }
      if (method === 'POST' && path === '/api/applications') {
        requireActor(user);
        return json(response, await createApplication(user, await readJson(request)), 201);
      }
      if (method === 'POST' && path === '/api/invites/accept') {
        requireActor(user);
        const { code } = await readJson(request);
        if (typeof code !== 'string' || !/^[A-Za-z0-9_-]{20,40}$/.test(code)) fail(404, 'Приглашение не найдено.');
        return json(response, await activateInvite(user, code));
      }
      if (method === 'POST' && path === '/api/invites') {
        requireAdmin(user);
        const body = await readJson(request);
        const username = field(body, 'username', 'Telegram работодателя', 5, 33).replace(/^@/, '').toLowerCase();
        if (!usernamePattern.test(username)) fail(400, 'Введите действительный @username.');
        const days = choose(Number(body.days), accessPeriods, 'Выберите срок доступа.');
        const code = randomBytes(18).toString('base64url');
        await db.prepare('INSERT INTO invites (code, username, expires, days, created) VALUES (?, ?, ?, ?, ?)').run(code, username, now() + 7 * DAY, days, now());
        return json(response, { url: appLink(config, 'invite_' + code), username, days }, 201);
      }
      if (method === 'GET' && path === '/api/desk') {
        requireActor(user, true);
        return json(response, await desk(user));
      }
      if (method === 'GET' && path === '/api/admin/templates') {
        requireAdmin(user);
        return json(response, await templates.listing());
      }
      const templatePath = path.match(/^\/api\/admin\/templates\/(vacancy|application|expiry)\/(test|save|cancel)$/);
      if (method === 'POST' && templatePath) {
        requireAdmin(user);
        const { revision } = await readJson(request);
        const message = await templates.action(templatePath[1], templatePath[2], revision);
        return json(response, { message, templates: await templates.listing() });
      }
      if (method === 'POST' && path === '/api/desk/projects') {
        requireActor(user, true);
        return json(response, await saveProject(user, await readJson(request)), 201);
      }
      const projectPath = path.match(/^\/api\/desk\/projects\/([a-z0-9-]{1,48})$/);
      if (method === 'PUT' && projectPath) {
        requireActor(user, true);
        return json(response, await saveProject(user, await readJson(request), projectPath[1]));
      }
      if (method === 'POST' && path === '/api/desk/jobs') {
        requireActor(user, true);
        return json(response, await saveJob(user, await readJson(request)), 201);
      }
      const jobPath = path.match(/^\/api\/desk\/jobs\/([a-z0-9-]{1,48})$/);
      if (method === 'PUT' && jobPath) {
        requireActor(user, true);
        return json(response, await saveJob(user, await readJson(request), jobPath[1]));
      }
      const entryPath = path.match(/^\/api\/desk\/applications\/(\d{1,12})$/);
      if (method === 'PUT' && entryPath) {
        requireActor(user, true);
        return json(response, await updateApplication(user, Number(entryPath[1]), await readJson(request)));
      }
      if (method === 'DELETE' && entryPath) {
        requireActor(user, true);
        const entry = await ownedApplication(Number(entryPath[1]), user);
        await db.prepare('DELETE FROM applications WHERE id = ?').run(entry.id);
        return json(response, { deleted: true });
      }
      const employerPath = path.match(/^\/api\/admin\/employers\/(\d{1,15})$/);
      if (method === 'POST' && employerPath) {
        requireAdmin(user);
        return json(response, await manageEmployer(Number(employerPath[1]), await readJson(request)));
      }
      fail(404, 'Страница не найдена.');
    } catch (error) {
      if (response.destroyed) return;
      if (error instanceof RequestError || error instanceof TemplateError) return json(response, { error: error.message }, error.status);
      if (error instanceof SheetsError) {
        console.error('Google Таблицы SIENT SEARCH:', error.code);
        return json(response, { error: error.message }, 503);
      }
      console.error('Ошибка SIENT SEARCH:', error.code || error.name);
      return json(response, { error: 'Произошла ошибка. Попробуйте ещё раз.' }, 500);
    }
  }
  return {
    handler: (request, response) => db.withScope(() => handler(request, response)),
    db,
    sendNotifications: options => db.withScope(() => sendNotifications(options)),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const config = getConfig(process.argv.includes('--demo'));
    const app = await createApp(config);
    const server = createServer(app.handler);
    const timer = setInterval(() => {
      app.sendNotifications().catch(error => console.error('Очередь уведомлений:', error.code || error.name));
    }, config.sheetsUrl ? 5 * 60 * 1000 : 1500);
    timer.unref();
    server.once('close', () => {
      clearInterval(timer);
      app.db.close();
    });
    server.listen(config.port, config.host, () => {
      console.log('SIENT SEARCH · http://' + config.host + ':' + server.address().port + (config.demo ? ' · деморежим' : ''));
    });
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
