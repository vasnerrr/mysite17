const SIENT_META = '_SIENT';
const SIENT_META_ID = 72000;
const SIENT_FIRST_TAB_ID = 72001;
const SIENT_TRIGGER = 'runSientNotifications';
const SIENT_CELL_PART_LENGTH = 45000;

function setupSientSearch() {
  const spreadsheet = SpreadsheetApp.getActiveSpreadsheet();
  if (!spreadsheet) throw new Error('Откройте Apps Script из меню «Расширения» вашей Google Таблицы.');
  const properties = PropertiesService.getScriptProperties();
  validateSientSecret_(properties.getProperty('SHEETS_SHARED_SECRET'), 'SHEETS_SHARED_SECRET');
  properties.setProperty('SPREADSHEET_ID', spreadsheet.getId());
  const response = Sheets.Spreadsheets.get(spreadsheet.getId(), { fields: 'spreadsheetId' });
  console.log('Таблица подключена: ' + (response.spreadsheetId === spreadsheet.getId() ? 'да' : 'нет'));
}

function installSientNotificationTrigger() {
  notificationSettings_();
  const triggers = ScriptApp.getProjectTriggers().filter(trigger => trigger.getHandlerFunction() === SIENT_TRIGGER);
  if (!triggers.length) ScriptApp.newTrigger(SIENT_TRIGGER).timeBased().everyMinutes(5).create();
  for (const trigger of triggers.slice(1)) ScriptApp.deleteTrigger(trigger);
  console.log('Проверка очереди будет запускаться каждые 5 минут.');
}

function runSientNotifications() {
  const { url, secret } = notificationSettings_();
  const response = UrlFetchApp.fetch(url + '/api/internal/notifications', {
    method: 'get', headers: { Authorization: 'Bearer ' + secret }, muteHttpExceptions: true,
    followRedirects: false,
  });
  if (response.getResponseCode() !== 200) throw new Error('Проверка очереди вернула HTTP ' + response.getResponseCode());
  const result = JSON.parse(response.getContentText());
  if (result.ok !== true) throw new Error('Сайт не подтвердил проверку очереди.');
}

function notificationSettings_() {
  const properties = PropertiesService.getScriptProperties();
  const url = (properties.getProperty('PUBLIC_URL') || '').replace(/\/$/, '');
  if (!/^https:\/\/[A-Za-z0-9.-]+$/.test(url)) throw new Error('Укажите PUBLIC_URL в свойствах скрипта.');
  const secret = properties.getProperty('CRON_SECRET');
  validateSientSecret_(secret, 'CRON_SECRET');
  return { url, secret };
}

function validateSientSecret_(secret, name) {
  if (!/^[A-Za-z0-9_-]{24,256}$/.test(secret || '')) throw new Error('Проверьте свойство ' + name + '.');
}

function doPost(event) {
  let envelope;
  let message;
  try {
    envelope = JSON.parse(event.postData.contents);
    if (typeof envelope.payload !== 'string' || !/^[a-f0-9]{64}$/.test(envelope.signature || '')) {
      return sientResponse_({ ok: false, error: 'unauthorized' });
    }
    const secret = PropertiesService.getScriptProperties().getProperty('SHEETS_SHARED_SECRET');
    if (!secret || !checkSignature_(envelope, secret)) return sientResponse_({ ok: false, error: 'unauthorized' });
    message = JSON.parse(envelope.payload);
    if (!Number.isSafeInteger(message.time) || Math.abs(Date.now() - message.time) > 300000) {
      return sientResponse_({ ok: false, error: 'unauthorized' });
    }
  } catch (error) {
    return sientResponse_({ ok: false, error: 'unauthorized' });
  }
  const id = PropertiesService.getScriptProperties().getProperty('SPREADSHEET_ID');
  if (!id) return sientResponse_({ ok: false, error: 'setup' });
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(3500)) return sientResponse_({ ok: false, error: 'busy' });
  try {
    if (message.operation === 'read') return sientResponse_(readSientTables_(id, message));
    if (message.operation === 'write') return sientResponse_(writeSientTables_(id, message));
    return sientResponse_({ ok: false, error: 'invalid' });
  } catch (error) {
    console.error('Ошибка Google Таблицы SIENT SEARCH: ' + error.name);
    return sientResponse_({ ok: false, error: 'storage' });
  } finally {
    lock.releaseLock();
  }
}

function sientResponse_(object) {
  return ContentService.createTextOutput(JSON.stringify(object)).setMimeType(ContentService.MimeType.JSON);
}

function checkSignature_(envelope, secret) {
  const bytes = Utilities.computeHmacSha256Signature(envelope.payload, secret, Utilities.Charset.UTF_8);
  const expected = bytes.map(byte => ((byte + 256) % 256).toString(16).padStart(2, '0')).join('');
  let mismatch = 0;
  for (let index = 0; index < expected.length; index += 1) mismatch |= expected.charCodeAt(index) ^ envelope.signature.charCodeAt(index);
  return mismatch === 0;
}

function textCell_(value) {
  if (value === null || value === undefined) return {};
  if (typeof value === 'number') return { userEnteredValue: { numberValue: value } };
  return { userEnteredValue: { stringValue: String(value) } };
}

function columnsIn_(columns) {
  return columns.reduce((width, column) => width + column.parts, 0);
}

function a1Column_(number) {
  let label = '';
  for (let value = number; value > 0; value = Math.floor((value - 1) / 26)) {
    label = String.fromCharCode(65 + ((value - 1) % 26)) + label;
  }
  return label;
}

function a1Sheet_(title) {
  return "'" + title.replace(/'/g, "''") + "'";
}

function updateRow_(sheetId, rowIndex, values) {
  return {
    updateCells: {
      start: { sheetId, rowIndex, columnIndex: 0 },
      rows: [{ values: values.map(textCell_) }], fields: 'userEnteredValue',
    },
  };
}

function packRow_(row, columns) {
  if (row === null) return Array(columnsIn_(columns)).fill(null);
  const result = [];
  for (const [index, column] of columns.entries()) {
    if (column.parts === 1) {
      result.push(row[index]);
      continue;
    }
    const value = row[index] == null ? '' : String(row[index]);
    let position = 0;
    for (let part = 0; part < column.parts; part += 1) {
      let end = Math.min(value.length, position + SIENT_CELL_PART_LENGTH);
      if (end < value.length && /[\uD800-\uDBFF]/.test(value.charAt(end - 1))) end -= 1;
      result.push(position < value.length ? value.slice(position, end) : null);
      position = end;
    }
    if (position < value.length) throw new Error('Превышен размер ячейки.');
  }
  return result;
}

function unpackRow_(values, columns) {
  if (!values.length || values.every(value => value === '')) return null;
  let offset = 0;
  return columns.map(column => {
    const value = column.parts === 1 ? values[offset] : values.slice(offset, offset + column.parts).join('');
    offset += column.parts;
    if (value === undefined || value === '') return column.nullable ? null : '';
    return column.type === 'INTEGER' ? Number(value) : String(value);
  });
}

function addSheet_(sheetId, title, rowCount, columnCount, hidden) {
  return {
    addSheet: {
      properties: {
        sheetId, title, hidden,
        gridProperties: { rowCount, columnCount, frozenRowCount: hidden ? 0 : 1 },
      },
    },
  };
}

function createSientTabs_(id, layout, seed, existing) {
  const existingIds = new Set(existing.map(item => item.properties.sheetId));
  const existingNames = new Set(existing.map(item => item.properties.title));
  const allNames = [SIENT_META, ...layout.map(table => table.title)];
  if (allNames.some((title, index) => existingNames.has(title) || existingIds.has(SIENT_META_ID + index))) {
    return { ok: false, error: 'occupied' };
  }
  const capacities = seed.map(rows => Math.max(64, rows.length + 1));
  const revision = Utilities.getUuid();
  const batch = [
    addSheet_(SIENT_META_ID, SIENT_META, 4, 4, true),
    updateRow_(SIENT_META_ID, 0, [revision, JSON.stringify(layout), JSON.stringify(capacities)]),
  ];
  for (const [index, table] of layout.entries()) {
    const sheetId = SIENT_FIRST_TAB_ID + index;
    const header = table.columns.flatMap(column =>
      Array.from({ length: column.parts }, (_, part) => column.name + (part > 0 ? '_' + (part + 1) : '')));
    batch.push(addSheet_(sheetId, table.title, capacities[index], header.length, false));
    batch.push(updateRow_(sheetId, 0, header));
    batch.push({
      repeatCell: {
        range: { sheetId, startRowIndex: 0, endRowIndex: 1 },
        cell: { userEnteredFormat: { backgroundColor: { red: 0.14, green: 0.17, blue: 0.25 }, textFormat: { bold: true, foregroundColor: { red: 1, green: 1, blue: 1 } } } },
        fields: 'userEnteredFormat',
      },
    });
    for (const [position, row] of seed[index].entries()) batch.push(updateRow_(sheetId, position + 1, packRow_(row, table.columns)));
  }
  Sheets.Spreadsheets.batchUpdate({ requests: batch }, id);
  return { ok: true, created: true, revision, tables: seed };
}

function readSientTables_(id, message) {
  const { layout, seed } = message;
  const ranges = [a1Sheet_(SIENT_META) + '!A1:C1', ...layout.map(table =>
    a1Sheet_(table.title) + '!A2:' + a1Column_(columnsIn_(table.columns)))];
  let result;
  try {
    result = Sheets.Spreadsheets.Values.batchGet(id, { ranges, valueRenderOption: 'UNFORMATTED_VALUE' });
  } catch (error) {
    const { sheets } = Sheets.Spreadsheets.get(id, { fields: 'sheets(properties(sheetId,title))' });
    const existingNames = new Set(sheets.map(item => item.properties.title));
    if (existingNames.has(SIENT_META)) {
      if (layout.some(table => !existingNames.has(table.title))) return { ok: false, error: 'setup' };
      throw error;
    }
    return createSientTabs_(id, layout, seed, sheets);
  }
  const meta = result.valueRanges[0].values?.[0];
  if (!meta?.[0] || meta[1] !== JSON.stringify(layout)) return { ok: false, error: 'setup' };
  const tables = layout.map((table, index) =>
    (result.valueRanges[index + 1].values || []).map(row => unpackRow_(row, table.columns)));
  return { ok: true, revision: meta[0], tables };
}

function writeSientTables_(id, message) {
  const { revision, nextRevision, edits } = message;
  if (!/^[a-f0-9-]{36}$/.test(nextRevision || '') || !Array.isArray(edits)) return { ok: false, error: 'invalid' };
  const meta = Sheets.Spreadsheets.Values.get(id, a1Sheet_(SIENT_META) + '!A1:C1', { valueRenderOption: 'UNFORMATTED_VALUE' }).values?.[0];
  if (!meta?.[0]) return { ok: false, error: 'setup' };
  if (meta[0] === nextRevision) return { ok: true };
  if (meta[0] !== revision) return { ok: false, error: 'conflict' };
  const layout = JSON.parse(meta[1]);
  const capacities = JSON.parse(meta[2]);
  if (edits.length !== layout.length) return { ok: false, error: 'invalid' };
  const batch = [];
  for (const [index, changes] of edits.entries()) {
    if (!Array.isArray(changes)) return { ok: false, error: 'invalid' };
    if (!changes.length) continue;
    const sheetId = SIENT_FIRST_TAB_ID + index;
    let needed = capacities[index];
    const { columns } = layout[index];
    for (const [position, row] of changes) {
      if (!Number.isSafeInteger(position) || position < 0 ||
        (row !== null && (!Array.isArray(row) || row.length !== columns.length))) return { ok: false, error: 'invalid' };
      needed = Math.max(needed, position + 2);
    }
    if (needed > capacities[index]) {
      const growth = Math.max(64, needed - capacities[index]);
      batch.push({ appendDimension: { sheetId, dimension: 'ROWS', length: growth } });
      capacities[index] += growth;
    }
    for (const [position, row] of changes) batch.push(updateRow_(sheetId, position + 1, packRow_(row, columns)));
  }
  batch.push(updateRow_(SIENT_META_ID, 0, [nextRevision, meta[1], JSON.stringify(capacities)]));
  Sheets.Spreadsheets.batchUpdate({ requests: batch }, id);
  return { ok: true };
}
