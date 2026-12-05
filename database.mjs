import { AsyncLocalStorage } from 'node:async_hooks';
import { mkdir } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export function bindStatement(connection, sql) {
  const statement = connection.prepare(sql);
  statement.setAllowUnknownNamedParameters(true);
  return statement;
}

export function statementResult(statement, method, args) {
  const result = statement[method](...args);
  if (method === 'run') return { changes: Number(result.changes), lastInsertRowid: Number(result.lastInsertRowid) };
  return result;
}

export async function connectDatabase(config) {
  const filename = config.database === ':memory:' ? ':memory:' : resolve(config.database);
  if (filename !== ':memory:') await mkdir(dirname(filename), { recursive: true });
  const database = new DatabaseSync(filename);
  database.exec('PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL;');
  const scope = new AsyncLocalStorage();
  let tail = Promise.resolve();

  function exclusive(operation) {
    if (scope.getStore()) return operation();
    const next = tail.then(operation);
    tail = next.catch(() => {});
    return next;
  }

  function prepare(sql) {
    const execute = (method, args) => exclusive(() => statementResult(bindStatement(database, sql), method, args));
    return {
      get: (...args) => execute('get', args),
      all: (...args) => execute('all', args),
      run: (...args) => execute('run', args),
    };
  }

  function transaction(operation) {
    if (scope.getStore()) return operation();
    return exclusive(async () => {
      database.exec('BEGIN IMMEDIATE');
      try {
        const result = await scope.run(true, operation);
        database.exec('COMMIT');
        return result;
      } catch (error) {
        database.exec('ROLLBACK');
        throw error;
      }
    });
  }

  return {
    prepare, transaction, withScope: operation => operation(),
    exec: sql => exclusive(() => database.exec(sql)), close: () => database.close(),
  };
}
