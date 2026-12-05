import { randomBytes } from 'node:crypto';
import { appLink } from './telegram.mjs';

const project = ['Sient', 60];
const vacancy = ['Менеджер по поиску клиентов', 110];
const definitions = {
  vacancy: {
    label: 'Новая вакансия',
    audience: 'Подписчикам при публикации вакансии',
    text: 'Новая вакансия в SIENT SEARCH\n{{проект}} · {{вакансия}}',
    variables: { проект: project, вакансия: vacancy, оплата: ['От 10% с оплаты клиента', 100] },
    button: 'Открыть вакансию',
    testLink: 'job_sient-sales',
  },
  application: {
    label: 'Новая анкета',
    audience: 'Работодателю и администратору при новом отклике',
    text: 'Новая анкета в SIENT SEARCH\n{{проект}} · {{вакансия}}',
    variables: { проект: project, вакансия: vacancy },
    button: 'Открыть анкету',
    testLink: 'desk',
  },
  expiry: {
    label: 'Истекает доступ',
    audience: 'Работодателю за три дня до конца доступа',
    text: 'Доступ к кабинету SIENT SEARCH действует до {{дата}}. Вакансии скроются из каталога после этой даты. Чтобы продлить доступ, напишите @kemarp.',
    variables: { дата: ['20 декабря', 48] },
    button: 'Открыть кабинет',
    testLink: 'desk',
  },
};
const simpleEntities = new Set([
  'bold', 'italic', 'underline', 'strikethrough', 'spoiler', 'blockquote', 'expandable_blockquote', 'code',
]);
const variablePattern = /\{\{([^{}]*)\}\}/gu;
const revisionPattern = /^[a-f0-9]{16}$/;
const seconds = () => Math.floor(Date.now() / 1000);
const variable = name => '{{' + name + '}}';
const draftActions = { test: 'Отправить тест себе', save: 'Сохранить', cancel: 'Отменить' };

export class TemplateError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function supportedEntities(text, incoming = []) {
  return incoming.flatMap(({ type, offset, length, url, language, custom_emoji_id }) => {
    if (!Number.isInteger(offset) || !Number.isInteger(length) || offset < 0 || length < 1 || offset + length > text.length) {
      throw new TemplateError(400, 'Не удалось прочитать форматирование. Выделите фрагмент заново и отправьте текст ещё раз.');
    }
    const entity = { type, offset, length };
    if (simpleEntities.has(type)) return [entity];
    if (type === 'pre') return [{ ...entity, ...(language && { language }) }];
    if (type === 'text_link' && typeof url === 'string' && /^(https?:\/\/|tg:\/\/)/i.test(url)) return [{ ...entity, url }];
    if (type === 'custom_emoji' && typeof custom_emoji_id === 'string' && /^\d+$/.test(custom_emoji_id)) {
      return [{ ...entity, custom_emoji_id }];
    }
    if (['text_link', 'custom_emoji', 'text_mention'].includes(type)) {
      throw new TemplateError(400, 'Проверьте премиум-эмодзи и ссылки. Для упоминаний укажите @username.');
    }
    return [];
  });
}

function renderTemplate({ text, entities }, values) {
  let index = 0;
  let rendered = '';
  const spans = [];
  for (const match of text.matchAll(variablePattern)) {
    const [token, name] = match;
    if (!Object.hasOwn(values, name)) throw new TemplateError(400, 'Переменная ' + token + ' недоступна в этом шаблоне.');
    const start = match.index;
    const end = start + token.length;
    const value = values[name];
    rendered += text.slice(index, start) + value;
    spans.push({ start, end, delta: value.length - token.length });
    index = end;
  }
  rendered += text.slice(index);
  function adjust(position) {
    let updated = position;
    for (const { start, end, delta } of spans) {
      if (position <= start) break;
      if (position < end) throw new TemplateError(400, 'Примените форматирование ко всей переменной, включая скобки.');
      updated += delta;
    }
    return updated;
  }
  const adjusted = entities.map(entity => {
    const offset = adjust(entity.offset);
    return { ...entity, offset, length: adjust(entity.offset + entity.length) - offset };
  });
  return { text: rendered, entities: adjusted };
}

const decode = row => ({ text: row.text, entities: JSON.parse(row.entities) });
const defaults = kind => ({ text: definitions[kind].text, entities: [] });
const valuesFor = (kind, transform) => Object.fromEntries(
  Object.entries(definitions[kind].variables).map(([name, [sample, limit]]) => [name, transform(sample, limit)]),
);

export function createTemplateEditor({ db, config, callTelegram }) {
  const active = db.prepare('SELECT * FROM notification_templates WHERE kind = ?');
  const draft = db.prepare('SELECT * FROM notification_template_drafts WHERE kind = ?');
  const session = db.prepare('SELECT * FROM notification_template_sessions WHERE admin = ? AND expires > ?');
  const clearSession = db.prepare('DELETE FROM notification_template_sessions WHERE admin = ? AND kind = ?');
  const clearDraft = db.prepare('DELETE FROM notification_template_drafts WHERE kind = ?');
  const setSession = db.prepare(`
    INSERT INTO notification_template_sessions (admin, kind, expires) VALUES (?, ?, ?)
    ON CONFLICT(admin) DO UPDATE SET kind = excluded.kind, expires = excluded.expires
  `);
  const draftUpsert = db.prepare(`
    INSERT INTO notification_template_drafts (kind, text, entities, revision, tested_at) VALUES (?, ?, ?, ?, NULL)
    ON CONFLICT(kind) DO UPDATE SET text = excluded.text, entities = excluded.entities, revision = excluded.revision,
      tested_at = NULL
  `);

  const editLink = kind => 'https://t.me/' + config.bot + '?start=template_' + kind;
  const appButton = (label, parameter) => ({ text: label, url: appLink(config, parameter) });
  const returnButton = () => appButton('Шаблоны рассылок', 'desk_templates');
  const chat = (message, payload = {}) => callTelegram(config, 'sendMessage', { chat_id: config.admin, text: message, ...payload });
  const feedback = (message, rows = []) => chat(message, { reply_markup: { inline_keyboard: [...rows, [returnButton()]] } })
    .catch(error => console.error('Ответ редактора шаблонов:', error.code || error.name));
  const draftButtons = (kind, revision) => [
    [{ text: draftActions.test, callback_data: 'nt:test:' + kind + ':' + revision }],
    ['save', 'cancel'].map(action => ({ text: draftActions[action], callback_data: 'nt:' + action + ':' + kind + ':' + revision })),
  ];

  async function listing() {
    const [savedRows, draftRows] = await Promise.all([
      db.prepare('SELECT * FROM notification_templates').all(),
      db.prepare('SELECT * FROM notification_template_drafts').all(),
    ]);
    const savedByKind = new Map(savedRows.map(row => [row.kind, row]));
    const draftByKind = new Map(draftRows.map(row => [row.kind, row]));
    return Object.entries(definitions).map(([kind, definition]) => {
      const saved = savedByKind.get(kind);
      const pending = draftByKind.get(kind);
      return {
        kind, label: definition.label, audience: definition.audience,
        editUrl: config.demo ? null : editLink(kind),
        variables: Object.keys(definition.variables).map(variable),
        active: { ...(saved ? decode(saved) : defaults(kind)), updated: saved?.updated ?? null },
        draft: pending ? { ...decode(pending), revision: pending.revision, testedAt: pending.tested_at } : null,
      };
    });
  }

  async function latest(kind, revision) {
    const row = await draft.get(kind);
    if (typeof revision !== 'string' || !revisionPattern.test(revision) || !row || row.revision !== revision) {
      throw new TemplateError(409, 'Черновик изменился или уже закрыт. Обновите раздел и откройте актуальный черновик.');
    }
    return row;
  }

  async function test(kind, revision) {
    const row = await latest(kind, revision);
    if (config.demo) throw new TemplateError(409, 'Тестовое сообщение доступно в Telegram.');
    const sample = renderTemplate(decode(row), valuesFor(kind, value => value));
    const definition = definitions[kind];
    const customEmoji = sample.entities.filter(entity => entity.type === 'custom_emoji');
    let delivered;
    try {
      delivered = await chat(sample.text, {
        entities: sample.entities,
        reply_markup: { inline_keyboard: [[appButton(definition.button, definition.testLink)]] },
      });
    } catch (error) {
      if (error.code === 403) throw new TemplateError(409, 'Откройте личный чат с ботом и нажмите «Старт», затем повторите тест.');
      if (error.code === 400 && customEmoji.length) throw new TemplateError(422, 'Telegram отклонил сообщение с премиум-эмодзи. Проверьте Telegram Premium у владельца бота.');
      throw new TemplateError(502, 'Бот не смог отправить тест. Попробуйте ещё раз.');
    }
    if (customEmoji.some(emoji => !delivered?.entities?.some(entity =>
      entity.type === 'custom_emoji' && entity.offset === emoji.offset &&
      entity.length === emoji.length && entity.custom_emoji_id === emoji.custom_emoji_id))) {
      throw new TemplateError(422, 'Тест пришёл без премиум-эмодзи. Проверьте Telegram Premium у владельца бота и повторите тест.');
    }
    const result = await db.prepare('UPDATE notification_template_drafts SET tested_at = ? WHERE kind = ? AND revision = ?')
      .run(seconds(), kind, revision);
    if (!result.changes) throw new TemplateError(409, 'Пока бот отправлял тест, черновик изменился. Проверьте новую версию.');
    return 'Тест отправлен в личный чат с ботом.';
  }

  async function action(kind, operation, revision) {
    if (operation === 'test') return test(kind, revision);
    return db.transaction(async () => {
      const row = await latest(kind, revision);
      if (operation === 'save') {
        if (!row.tested_at) throw new TemplateError(409, 'Сначала отправьте себе тест этой версии.');
        await db.prepare(`
          INSERT INTO notification_templates (kind, text, entities, updated) VALUES (?, ?, ?, ?)
          ON CONFLICT(kind) DO UPDATE SET text = excluded.text, entities = excluded.entities, updated = excluded.updated
        `).run(kind, row.text, row.entities, seconds());
      }
      await clearDraft.run(kind);
      await clearSession.run(config.admin, kind);
      return operation === 'save' ? 'Шаблон сохранён. Он будет использован в следующих уведомлениях.' : 'Черновик удалён.';
    });
  }

  async function receiveMessage(message) {
    if (message.from.id !== config.admin || message.chat.id !== config.admin || typeof message.text !== 'string') return;
    const command = message.text.trim().match(/^\/start(?:@[A-Za-z0-9_]+)?\s+template_(vacancy|application|expiry)$/);
    if (command) {
      const kind = command[1];
      const definition = definitions[kind];
      const pending = await draft.get(kind);
      const current = pending || await active.get(kind);
      const template = current ? decode(current) : defaults(kind);
      const prompt = 'Шаблон «' + definition.label + '»\n\n' +
        'Отправьте текст шаблона целиком. Оформляйте его в Telegram и вставляйте премиум-эмодзи обычным способом. ' +
        'Время на отправку — 30 минут.\n\nДоступные переменные\n' +
        Object.entries(definition.variables).map(([name, [sample]]) => variable(name) + ' — ' + sample).join('\n') +
        '\n\nСообщение ниже можно скопировать и отредактировать.';
      await setSession.run(config.admin, kind, seconds() + 1800);
      return async () => {
        await chat(prompt);
        await chat(template.text, {
          entities: template.entities,
          reply_markup: { inline_keyboard: pending ? [...draftButtons(kind, pending.revision), [returnButton()]] : [[returnButton()]] },
        });
      };
    }
    if (/^\s*\/(start|stop)(?:@[A-Za-z0-9_]+)?(?:\s|$)/.test(message.text)) return;
    const editing = await session.get(config.admin, seconds());
    if (!editing) return;
    const kind = editing.kind;
    const value = message.text;
    try {
      if (!value.trim() || value.length > 4096) throw new TemplateError(400, 'Отправьте текст длиной до 4096 символов.');
      const entities = supportedEntities(value, message.entities);
      const longest = renderTemplate({ text: value, entities }, valuesFor(kind, (_, limit) => 'я'.repeat(limit)));
      if (longest.text.length > 4096) throw new TemplateError(400, 'Сократите шаблон, чтобы в сообщении хватило места для подстановки переменных.');
      const revision = randomBytes(8).toString('hex');
      await draftUpsert.run(kind, value, JSON.stringify(entities), revision);
      return () => feedback('Черновик «' + definitions[kind].label + '» готов. Отправьте тест себе и проверьте сообщение в этом чате перед сохранением.', draftButtons(kind, revision));
    } catch (error) {
      if (!(error instanceof TemplateError)) throw error;
      return () => feedback(error.message);
    }
  }

  function receiveCallback(query) {
    const match = query?.data?.match(/^nt:(test|save|cancel):(vacancy|application|expiry):([a-f0-9]{16})$/);
    if (!match || query.from?.id !== config.admin ||
      query.message?.chat?.id !== config.admin || query.message.chat.type !== 'private') return;
    const [, operation, kind, revision] = match;
    return async () => {
      await callTelegram(config, 'answerCallbackQuery', { callback_query_id: query.id })
        .catch(error => console.error('Подтверждение кнопки шаблона:', error.code || error.name));
      try {
        const result = await action(kind, operation, revision);
        if (operation === 'test') {
          await feedback('Проверьте сообщение выше. Если всё выглядит как нужно, сохраните шаблон.', [
            [{ text: draftActions.save, callback_data: 'nt:save:' + kind + ':' + revision }],
          ]);
        } else {
          await feedback(result);
        }
      } catch (error) {
        if (!(error instanceof TemplateError)) console.error('Действие редактора шаблонов:', error.code || error.name);
        await feedback(error instanceof TemplateError ? error.message : 'Не удалось выполнить действие. Попробуйте ещё раз.');
      }
    };
  }

  async function format(kind, values) {
    const row = await active.get(kind);
    return renderTemplate(row ? decode(row) : defaults(kind), values);
  }

  return { listing, action, receiveMessage, receiveCallback, format };
}
