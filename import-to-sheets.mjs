import { mkdtemp, rm, rmdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import { openDatabase } from './server.mjs';
import { createSheetsDatabase, validateSheetsConfig } from './sheets-database.mjs';
import { getConfig } from './telegram.mjs';

const filename = process.argv[2];
let folder;
let source;
let schema;

try {
  if (!filename) throw new Error('Укажите старый файл SQLite: npm run sheets:import -- путь/к/файлу.sqlite');
  const config = getConfig();
  validateSheetsConfig(config);
  folder = await mkdtemp(join(tmpdir(), 'sient-search-import-'));
  const snapshot = join(folder, 'snapshot.sqlite');
  const original = new DatabaseSync(resolve(filename), { readOnly: true });
  try {
    await backup(original, snapshot);
  } finally {
    original.close();
  }
  source = await openDatabase({ ...config, database: snapshot });
  schema = await openDatabase({ ...config, database: ':memory:' });
  const database = await createSheetsDatabase(config, schema, source);
  if (!await database.initialize()) throw new Error('Таблица SIENT SEARCH уже инициализирована. Для импорта выберите пустую Google Таблицу.');
  console.log('Данные перенесены в Google Таблицу.');
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
} finally {
  source?.close();
  schema?.close();
  if (folder) {
    await Promise.all(['snapshot.sqlite', 'snapshot.sqlite-wal', 'snapshot.sqlite-shm', 'snapshot.sqlite-journal']
      .map(name => rm(join(folder, name), { force: true })));
    await rmdir(folder);
  }
}
