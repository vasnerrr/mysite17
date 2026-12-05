import { AsyncLocalStorage } from 'node:async_hooks';
import { createHmac, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { bindStatement, statementResult } from './database.mjs';

const worksheetNames = {
  projects: 'Проекты', jobs: 'Вакансии', applications: 'Анкеты',
  people: 'Пользователи', employers: 'Работодатели', invites: 'Приглашения',
  notification_templates: 'Шаблоны', notification_template_drafts: 'Черновики шаблонов',
  notifications: 'Очередь уведомлений', notification_template_sessions: 'Редактор шаблонов',
  telegram_updates: 'События Telegram',
};
const splitColumns = { logo: 7, entities: 10 };
const changesData = /^\s*(?:INSERT|UPDATE|DELETE|REPLACE)\b/i;
const quote = name => '"' + name.replaceAll('"', '""') + '"';
const placeholders = count => Array(count).fill('?').join(', ');

export class SheetsError extends Error {
  constructor(code, message = 'Связь с Google Таблицей временно недоступна. Попробуйте ещё раз.') {
    super(message);
    this.code = code;
  }
}

export function validateSheetsConfig(config) {
  if (!/^https:\/\/script\.google\.com\/(?:a\/macros\/[A-Za-z0-9.-]+\/s|macros\/s)\/[A-Za-z0-9_-]+\/exec$/.test(config.sheetsUrl ?? '') ||
    !/^[A-Za-z0-9_-]{24,256}$/.test(config.sheetsSecret ?? '')) {
    throw new Error('Укажите SHEETS_SCRIPT_URL и SHEETS_SHARED_SECRET.');
  }
}

function bridgeClient(config) {
  const fetchBridge = config.sheetsFetch || fetch;
  return async function request(operation, data) {
    const payload = JSON.stringify({ operation, time: Date.now(), ...data });
    const signature = createHmac('sha256', config.sheetsSecret).update(payload, 'utf8').digest('hex');
    let result;
    try {
      const response = await fetchBridge(config.sheetsUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ payload, signature }),
        signal: AbortSignal.timeout(18000),
      });
      if (!response.ok) throw new SheetsError('SHEETS_HTTP');
      result = await response.json();
    } catch {
      throw new SheetsError('SHEETS_CONNECTION');
    }
    if (result?.ok === true) return result;
    if (result?.error === 'conflict') throw new SheetsError('SHEETS_CONFLICT');
    if (result?.error === 'occupied') throw new SheetsError('SHEETS_OCCUPIED', 'В Google Таблице уже есть листы с такими именами. Проверьте настройки подключения.');
    if (result?.error === 'busy') throw new SheetsError('SHEETS_BUSY');
    if (result?.error === 'setup') throw new SheetsError('SHEETS_SETUP', 'Завершите настройку Google Таблицы в Apps Script.');
    if (result?.error === 'unauthorized') throw new SheetsError('SHEETS_AUTH');
    throw new SheetsError('SHEETS_REQUEST');
  };
}

async function catalog(database, seedSource) {
  const schema = await database.prepare("SELECT sql FROM sqlite_schema WHERE sql IS NOT NULL AND type IN ('table','index') AND name NOT LIKE 'sqlite_%' ORDER BY type DESC, rowid").all();
  const tables = [];
  for (const [name, title] of Object.entries(worksheetNames)) {
    const info = await database.prepare('PRAGMA table_info(' + quote(name) + ')').all();
    const columns = info.map(column => ({
      name: column.name, type: column.type, nullable: !column.notnull && !column.pk,
      parts: splitColumns[column.name] || 1,
    }));
    const key = info.findIndex(column => column.pk === 1);
    if (key === -1) throw new Error('У таблицы нет ключа: ' + name);
    const select = columns.map(column => quote(column.name)).join(', ');
    const rows = await seedSource.prepare('SELECT ' + select + ' FROM ' + quote(name) + ' ORDER BY ' + quote(columns[key].name)).all();
    tables.push({ name, title, columns, key, rows: rows.map(row => columns.map(column => row[column.name])) });
  }
  return { schema: schema.map(item => item.sql).join(';\n'), tables };
}

function rowChanges(previous, current, key) {
  const changes = [];
  const updated = new Map(current.map(row => [row[key], row]));
  const openRows = [];
  const next = previous.slice();
  for (const [index, row] of previous.entries()) {
    if (row === null || !updated.has(row[key])) {
      if (row !== null) changes.push([index, null]);
      next[index] = null;
      openRows.push(index);
      continue;
    }
    const latest = updated.get(row[key]);
    updated.delete(row[key]);
    if (JSON.stringify(latest) !== JSON.stringify(row)) {
      changes.push([index, latest]);
      next[index] = latest;
    }
  }
  for (const [offset, row] of [...updated.values()].entries()) {
    const index = openRows[offset] ?? next.length;
    // A deleted record's physical row can be reused in this batch.
    changes.push([index, row]);
    next[index] = row;
  }
  return { changes, next };
}

export async function createSheetsDatabase(config, source, seedSource = source) {
  const { schema, tables } = await catalog(source, seedSource);
  const layout = tables.map(({ title, columns }) => ({ title, columns }));
  const seed = tables.map(table => table.rows);
  const scope = new AsyncLocalStorage();
  const request = bridgeClient(config);

  async function withScope(operation) {
    if (scope.getStore()) return operation();
    const state = { snapshot: null, transaction: false };
    try {
      return await scope.run(state, operation);
    } finally {
      if (state.snapshot) (await state.snapshot.catch(() => null))?.connection.close();
    }
  }

  async function load() {
    const remote = await request('read', { layout, seed });
    if (typeof remote.revision !== 'string' || !Array.isArray(remote.tables) || remote.tables.length !== tables.length) {
      throw new SheetsError('SHEETS_SCHEMA');
    }
    const connection = new DatabaseSync(':memory:', { enableForeignKeyConstraints: false });
    try {
      connection.exec(schema);
      connection.exec('BEGIN');
      for (const [index, table] of tables.entries()) {
        const insert = connection.prepare('INSERT INTO ' + quote(table.name) + ' VALUES (' + placeholders(table.columns.length) + ')');
        for (const row of remote.tables[index]) if (row !== null) insert.run(...row);
      }
      connection.exec('COMMIT; PRAGMA foreign_keys = ON;');
    } catch (error) {
      connection.close();
      throw error;
    }
    return { connection, revision: remote.revision, tables: remote.tables };
  }

  function snapshot(state) {
    return state.snapshot ||= load();
  }

  async function commit(data) {
    const diff = tables.map((table, index) => {
      const columns = table.columns.map(column => quote(column.name));
      const rows = data.connection.prepare('SELECT ' + columns.join(', ') + ' FROM ' + quote(table.name) + ' ORDER BY ' + columns[table.key]).all();
      const values = rows.map(row => table.columns.map(column => row[column.name]));
      return rowChanges(data.tables[index], values, table.key);
    });
    const edits = diff.map(item => item.changes);
    if (!edits.some(changed => changed.length)) return;
    const nextRevision = randomUUID();
    await request('write', { revision: data.revision, nextRevision, edits });
    data.tables = diff.map(item => item.next);
    data.revision = nextRevision;
  }

  function transaction(operation) {
    return withScope(async () => {
      const state = scope.getStore();
      if (state.transaction) return operation();
      for (let attempt = 0; attempt < 4; attempt += 1) {
        const data = await snapshot(state);
        data.connection.exec('BEGIN');
        state.transaction = true;
        try {
          const result = await operation();
          await commit(data);
          data.connection.exec('COMMIT');
          return result;
        } catch (error) {
          data.connection.exec('ROLLBACK');
          if (error.code !== 'SHEETS_CONFLICT' && error.code !== 'SHEETS_BUSY') throw error;
          data.connection.close();
          state.snapshot = null;
          if (attempt === 3) throw error;
        } finally {
          state.transaction = false;
        }
      }
    });
  }

  function prepare(sql) {
    function execute(method, args) {
      const operation = async () => {
        const { connection } = await snapshot(scope.getStore());
        return statementResult(bindStatement(connection, sql), method, args);
      };
      return changesData.test(sql) ? transaction(operation) : withScope(operation);
    }
    return {
      get: (...args) => execute('get', args),
      all: (...args) => execute('all', args),
      run: (...args) => execute('run', args),
    };
  }

  async function initialize() {
    const remote = await request('read', { layout, seed });
    return remote.created === true;
  }

  return { prepare, transaction, withScope, initialize, close() {} };
}
