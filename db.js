const fs = require('fs');
const path = require('path');

// Локальный режим: программа упакована в .exe (process.pkg) или запущена с LOCAL_MODE=1.
// Тогда данные лежат в папке data РЯДОМ с программой (внутри .exe писать нельзя), а облачная
// база Supabase не используется вообще — всё хранится в файле на компьютере преподавателя.
const IS_PKG = !!process.pkg;
const LOCAL_MODE = IS_PKG || process.env.LOCAL_MODE === '1';
const APP_DIR = IS_PKG ? path.dirname(process.execPath) : __dirname;
const DATA_DIR = process.env.DATA_DIR || path.join(APP_DIR, 'data');
const FILE_PATH = path.join(DATA_DIR, 'db.json');
const ROW_KEY = 'db';

// ==================== ПОСТОЯННОЕ ХРАНИЛИЩЕ (Supabase Postgres) ====================
// Если заданы переменные окружения SUPABASE_URL / SUPABASE_SERVICE_KEY — данные
// сохраняются во внешней бесплатной базе Supabase (не стираются при простое/
// передеплое на бесплатном тарифе Render). Если переменные не заданы — используется
// только локальный файл (подходит для локальной разработки, но на Render такие
// данные стираются при каждом перезапуске сервиса).
const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_SERVICE_KEY = process.env.SUPABASE_SERVICE_KEY;
const USE_SUPABASE = !LOCAL_MODE && !!(SUPABASE_URL && SUPABASE_SERVICE_KEY);

let supabase = null;
if (USE_SUPABASE) {
  const { createClient } = require('@supabase/supabase-js');
  supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_KEY, {
    auth: { persistSession: false }
  });
  console.log('[db] Хранилище: Supabase Postgres (данные переживут перезапуск и передеплой)');
} else if (LOCAL_MODE) {
  console.log('[db] Локальный режим: данные хранятся в файле ' + path.join(DATA_DIR, 'db.json'));
} else {
  console.warn('[db] ВНИМАНИЕ: SUPABASE_URL/SUPABASE_SERVICE_KEY не заданы — используется только локальный файл data/db.json. На бесплатном тарифе Render эти данные стираются при простое/передеплое сервиса! Задайте переменные окружения, чтобы включить постоянное хранилище.');
}

if (!fs.existsSync(DATA_DIR)) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

// Кэш в памяти. Все синхронные чтения (load) идут отсюда — без сетевых обращений,
// поэтому переписывать многочисленные вызовы db.load() по всему server.js не нужно.
let cache = null;

function defaultData() {
  return { companies: {}, tests: {}, sessions: {}, labs: {}, drawingTasks: {}, answerKeys: {}, toleranceTasks: {}, translations: {}, materials: {} };
}

// Гарантирует, что во всех ожидаемых ключах лежат объекты, а не undefined —
// защита от падения всего процесса при частично повреждённом/устаревшем файле базы.
function normalize(data) {
  const d = data && typeof data === 'object' ? data : {};
  if (!d.companies || typeof d.companies !== 'object') d.companies = {};
  if (!d.tests || typeof d.tests !== 'object') d.tests = {};
  if (!d.sessions || typeof d.sessions !== 'object') d.sessions = {};
  if (!d.labs || typeof d.labs !== 'object') d.labs = {};
  if (!d.drawingTasks || typeof d.drawingTasks !== 'object') d.drawingTasks = {};
  if (!d.answerKeys || typeof d.answerKeys !== 'object') d.answerKeys = {};
  if (!d.toleranceTasks || typeof d.toleranceTasks !== 'object') d.toleranceTasks = {};
  if (!d.translations || typeof d.translations !== 'object') d.translations = {};
  if (!d.materials || typeof d.materials !== 'object') d.materials = {};
  return d;
}

// ==================== БЕЗОПАСНАЯ РАБОТА С ЛОКАЛЬНЫМ ФАЙЛОМ ====================
// 1) Запись атомарная: сначала во временный файл, затем rename. Если питание/процесс
//    оборвутся посреди записи, рабочий db.json останется целым (старой версии).
// 2) Ротация копий: не чаще раза в BACKUP_EVERY_MS в data/backups/ кладётся копия
//    текущего db.json, хранится последних BACKUP_KEEP штук.
// 3) При повреждении db.json сервер сам берёт самую свежую рабочую копию, а битый
//    файл не удаляет, а переименовывает в db.corrupt-<время>.json (для разбора).
// 4) Запись на диск откладывается на FILE_WRITE_DELAY_MS и склеивается: десятки
//    сдач подряд дают одну запись, а не десятки полных перезаписей базы.
const BACKUP_DIR = path.join(DATA_DIR, 'backups');
const BACKUP_KEEP = 10;
const BACKUP_EVERY_MS = 5 * 60 * 1000;
const FILE_WRITE_DELAY_MS = 1000;

function tryReadJson(file) {
  try {
    return { ok: true, data: normalize(JSON.parse(fs.readFileSync(file, 'utf8'))) };
  } catch (e) {
    return { ok: false, error: e };
  }
}

function listBackups() {
  try {
    return fs.readdirSync(BACKUP_DIR)
      .filter(f => /^db-.*\.json$/.test(f))
      .sort() // имя содержит время ГГГГММДД-ЧЧММСС → сортировка по имени = по времени
      .reverse()
      .map(f => path.join(BACKUP_DIR, f));
  } catch (e) {
    return [];
  }
}

function loadFromFile() {
  if (!fs.existsSync(FILE_PATH)) {
    // Основного файла нет (например, удалили вручную) — пробуем копии.
    for (const b of listBackups()) {
      const r = tryReadJson(b);
      if (r.ok) {
        console.warn('[db] db.json не найден — восстановлено из копии ' + path.basename(b));
        return r.data;
      }
    }
    return null;
  }
  const main = tryReadJson(FILE_PATH);
  if (main.ok) return main.data;

  console.error('[db] ОШИБКА: db.json повреждён:', main.error && main.error.message);
  try {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    fs.renameSync(FILE_PATH, path.join(DATA_DIR, 'db.corrupt-' + stamp + '.json'));
  } catch (e) { /* не критично */ }
  for (const b of listBackups()) {
    const r = tryReadJson(b);
    if (r.ok) {
      console.warn('[db] Восстановлено из резервной копии ' + path.basename(b) + ' (последние минуты работы могли не войти в копию)');
      return r.data;
    }
  }
  console.error('[db] Рабочих копий нет — запуск с пустой базой. Повреждённый файл сохранён как db.corrupt-*.json в папке data.');
  return null;
}

function rotateBackupIfNeeded() {
  try {
    if (!fs.existsSync(FILE_PATH)) return;
    fs.mkdirSync(BACKUP_DIR, { recursive: true });
    const existing = listBackups();
    if (existing.length) {
      const age = Date.now() - fs.statSync(existing[0]).mtimeMs;
      if (age < BACKUP_EVERY_MS) return;
    }
    const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
    fs.copyFileSync(FILE_PATH, path.join(BACKUP_DIR, 'db-' + stamp + '.json'));
    listBackups().slice(BACKUP_KEEP).forEach(f => { try { fs.unlinkSync(f); } catch (e) {} });
  } catch (e) {
    console.error('[db] Не удалось сделать резервную копию:', e);
  }
}

let fileWriteTimer = null;
let filePending = null;

function flushFileSync() {
  if (fileWriteTimer) { clearTimeout(fileWriteTimer); fileWriteTimer = null; }
  if (!filePending) return;
  const data = filePending;
  filePending = null;
  try {
    rotateBackupIfNeeded();
    const tmp = FILE_PATH + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(data));
    fs.renameSync(tmp, FILE_PATH);
  } catch (e) {
    console.error('[db] Ошибка записи локального файла:', e);
  }
}

function saveToFile(data) {
  filePending = data;
  if (!fileWriteTimer) fileWriteTimer = setTimeout(flushFileSync, FILE_WRITE_DELAY_MS);
}

// При штатном завершении (Ctrl+C, остановка службы, process.exit) дописываем отложенное.
process.on('exit', flushFileSync);
['SIGINT', 'SIGTERM'].forEach(sig => process.on(sig, () => { module.exports.finalFlush().finally(() => process.exit(0)); }));

// ==================== НАДЁЖНОЕ СОХРАНЕНИЕ В SUPABASE ====================
// Принципы (облачный режим):
//  1) База считается «готовой» только после успешной загрузки из Supabase. Пока она не готова,
//     запись в Supabase ЗАПРЕЩЕНА — иначе пустой кэш затёр бы настоящие данные.
//  2) Если Supabase не отвечает при старте, сервер НЕ подменяет данные пустой базой: он ждёт и
//     переподключается в фоне; API отвечает 503 («повторите позже»), студенческая страница
//     сама повторяет отправку ответов.
//  3) Неудачная запись повторяется (несколько попыток подряд + фоновая досылка последнего
//     состояния каждые 15 секунд), а при остановке сервера (деплой/перезапуск Render) последнее
//     состояние дописывается.
let supabaseReady = !USE_SUPABASE;
let supabaseDirty = false;

// Запись в Supabase «в фоне» (по умолчанию в облаке): запрос пользователя завершается сразу после
// изменения данных в памяти, а в Supabase уходит самое свежее состояние — не чаще раза в секунду и
// всегда одним запросом. Раньше каждый запрос ждал полной выгрузки базы в Supabase по очереди с
// остальными, из-за чего при нескольких студентах сайт «залипал». Старое поведение (ответ только
// после сохранения в Supabase): переменная окружения PERSIST_MODE=sync.
const WRITE_BEHIND = USE_SUPABASE && process.env.PERSIST_MODE !== 'sync';
const PERSIST_DEBOUNCE_MS = Number(process.env.PERSIST_DEBOUNCE_MS) || 1000;
let persistTimer = null;
let persistRunning = false;
let persistVersion = 0;     // растёт при каждом изменении данных
let persistedVersion = 0;   // последняя версия, подтверждённая Supabase
let lastSupabaseError = null;
let reconnectTimer = null;
const readyCallbacks = [];
let flushTimer = null;

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// ---- Дельта-синхронизация ----
// Раньше upsertOnce() отправлял в Supabase ВСЮ базу одной строкой при каждом изменении
// (каждая сдача теста = мегабайты исходящего трафика → лимит Render 5 ГБ быстро исчерпывался).
// Теперь база хранится «кусками»: одна строка app_data на каждую запись верхнего уровня
// (key = 'db2:<коллекция>:<id>', например одна сессия, один тест, одна компания).
// При сохранении сравниваются хэши и в Supabase уходят ТОЛЬКО изменившиеся куски.
// Старая строка key='db' остаётся нетронутой как резервная копия до миграции.
const CHUNK_PREFIX = 'db2:';
const CHUNK_MARKER = CHUNK_PREFIX + '__ready';   // пишется последним: «миграция завершена»
const BATCH_BYTES = 3 * 1024 * 1024;
const BATCH_ROWS = 50;
const crypto = require('crypto');
const lastSent = new Map();                      // ключ куска -> хэш последней подтверждённой версии

const hashOf = (str) => crypto.createHash('sha1').update(str).digest('hex');
const isPlainObj = (v) => v && typeof v === 'object' && !Array.isArray(v);

function buildChunks(data) {
  const chunks = new Map(); // key -> { row, json, hash }
  for (const k of Object.keys(data)) {
    const v = data[k];
    if (isPlainObj(v)) {
      for (const id of Object.keys(v)) {
        const value = { k, id, v: v[id] };
        const json = JSON.stringify(value);
        chunks.set(CHUNK_PREFIX + k + ':' + id, { value, size: json.length, hash: hashOf(json) });
      }
    } else if (v !== undefined) {
      const value = { k, whole: true, v };
      const json = JSON.stringify(value);
      chunks.set(CHUNK_PREFIX + k, { value, size: json.length, hash: hashOf(json) });
    }
  }
  return chunks;
}

function assembleChunks(rows) {
  const d = {};
  for (const r of rows) {
    const x = r.value;
    if (!x || typeof x.k !== 'string') continue;
    if (x.whole) { d[x.k] = x.v; continue; }
    if (!isPlainObj(d[x.k])) d[x.k] = {};
    d[x.k][x.id] = x.v;
  }
  return normalize(d);
}

async function syncChunks(data) {
  const chunks = buildChunks(data);
  const changed = [];
  for (const [key, c] of chunks) if (lastSent.get(key) !== c.hash) changed.push(key);
  const removed = [];
  for (const key of lastSent.keys()) if (!chunks.has(key)) removed.push(key);
  if (!changed.length && !removed.length) return;

  // пачки по размеру, чтобы один запрос не вышел слишком тяжёлым
  let batch = [], bytes = 0;
  const flushBatch = async () => {
    if (!batch.length) return;
    const rows = batch.map(key => ({ key, value: chunks.get(key).value, updated_at: new Date().toISOString() }));
    const { error } = await supabase.from('app_data').upsert(rows);
    if (error) throw error;
    for (const key of batch) lastSent.set(key, chunks.get(key).hash);
    batch = []; bytes = 0;
  };
  for (const key of changed) {
    const sz = chunks.get(key).size;
    if (batch.length && (bytes + sz > BATCH_BYTES || batch.length >= BATCH_ROWS)) await flushBatch();
    batch.push(key); bytes += sz;
  }
  await flushBatch();

  for (let i = 0; i < removed.length; i += 100) {
    const part = removed.slice(i, i + 100);
    const { error } = await supabase.from('app_data').delete().in('key', part);
    if (error) throw error;
    part.forEach(k => lastSent.delete(k));
  }
}

// Все отправки идут по очереди (finalFlush, фоновая досылка и обычное сохранение не пересекаются).
let syncChain = Promise.resolve();
function upsertOnce(data) {
  const p = syncChain.then(() => syncChunks(data));
  syncChain = p.catch(() => {});
  return p;
}

async function persistToSupabase(data) {
  if (!USE_SUPABASE) return;
  if (!supabaseReady) return; // никогда не пишем, пока не загрузили настоящие данные
  let lastErr = null;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      await upsertOnce(data);
      supabaseDirty = false;
      lastSupabaseError = null;
      return;
    } catch (e) {
      lastErr = e;
      if (attempt < 3) await sleep(400 * attempt);
    }
  }
  supabaseDirty = true;
  lastSupabaseError = (lastErr && lastErr.message) || String(lastErr);
  console.error('[db] Не удалось сохранить в Supabase (будет повтор в фоне):', lastSupabaseError);
  ensureFlusher();
}

async function persistSnapshot() {
  let lastErr = null;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      await upsertOnce(cache);
      lastSupabaseError = null;
      return true;
    } catch (e) {
      lastErr = e;
      if (attempt < 3) await sleep(400 * attempt);
    }
  }
  lastSupabaseError = (lastErr && lastErr.message) || String(lastErr);
  console.error('[db] Не удалось сохранить в Supabase (будет повтор в фоне):', lastSupabaseError);
  ensureFlusher();
  return false;
}

function schedulePersist() {
  persistVersion++;
  supabaseDirty = true;
  if (persistTimer || persistRunning) return;
  persistTimer = setTimeout(runPersist, PERSIST_DEBOUNCE_MS);
}

async function runPersist() {
  persistTimer = null;
  if (persistRunning || !supabaseReady || !cache) return;
  persistRunning = true;
  try {
    while (persistedVersion < persistVersion) {
      const v = persistVersion;
      const ok = await persistSnapshot();
      if (!ok) break;               // дальше повторит ensureFlusher()
      persistedVersion = v;
    }
  } finally {
    persistRunning = false;
    supabaseDirty = persistedVersion < persistVersion;
    // изменения могли прийти в момент завершения — не теряем их
    if (supabaseDirty && !persistTimer && !flushTimer) persistTimer = setTimeout(runPersist, PERSIST_DEBOUNCE_MS);
  }
}

// Фоновая досылка последнего состояния, пока Supabase не вернётся.
function ensureFlusher() {
  if (flushTimer || !USE_SUPABASE) return;
  flushTimer = setInterval(async () => {
    if (!supabaseDirty || !supabaseReady || !cache) { if (!supabaseDirty) { clearInterval(flushTimer); flushTimer = null; } return; }
    try {
      const v = persistVersion;
      await upsertOnce(cache);
      persistedVersion = Math.max(persistedVersion, v);
      supabaseDirty = persistedVersion < persistVersion; lastSupabaseError = null;
      console.log('[db] Отложенное сохранение в Supabase выполнено');
      clearInterval(flushTimer); flushTimer = null;
      if (supabaseDirty && WRITE_BEHIND && !persistTimer) persistTimer = setTimeout(runPersist, PERSIST_DEBOUNCE_MS);
    } catch (e) {
      lastSupabaseError = (e && e.message) || String(e);
    }
  }, 15000);
}

async function loadChunkRows() {
  const rows = [];
  const PAGE = 100;
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await supabase
      .from('app_data').select('key,value')
      .like('key', CHUNK_PREFIX + '%').order('key')
      .range(from, from + PAGE - 1);
    if (error) throw error;
    rows.push(...data);
    if (data.length < PAGE) break;
  }
  return rows;
}

async function connectSupabase() {
  lastSent.clear();
  const marker = await supabase.from('app_data').select('key').eq('key', CHUNK_MARKER).maybeSingle();
  if (marker.error) throw marker.error;

  if (marker.data) {
    // Новый формат: база собирается из кусков
    cache = assembleChunks(await loadChunkRows());
    for (const [key, c] of buildChunks(cache)) lastSent.set(key, c.hash);
    console.log('[db] Данные загружены из Supabase (покусковой формат)');
  } else {
    // Старый формат (одна строка key='db') или пусто — одноразовая миграция в куски.
    const { data, error } = await supabase.from('app_data').select('value').eq('key', ROW_KEY).maybeSingle();
    if (error) throw error;
    let source;
    if (data && data.value) {
      cache = normalize(data.value);
      source = 'старая строка db';
    } else {
      const fileData = loadFromFile();
      cache = fileData || defaultData();
      source = fileData ? 'локальный файл' : 'пустая база';
    }
    await upsertOnce(cache);
    const { error: mErr } = await supabase.from('app_data')
      .upsert({ key: CHUNK_MARKER, value: { migrated_from: source }, updated_at: new Date().toISOString() });
    if (mErr) throw mErr;
    console.log('[db] Миграция в покусковой формат выполнена (источник: ' + source + '). Старая строка db сохранена как резервная копия.');
  }
  supabaseReady = true;
  lastSupabaseError = null;
}

function startReconnectLoop() {
  if (reconnectTimer) return;
  reconnectTimer = setInterval(async () => {
    try {
      await connectSupabase();
      clearInterval(reconnectTimer); reconnectTimer = null;
      console.log('[db] Подключение к Supabase восстановлено — сервер принимает запросы');
      for (const fn of readyCallbacks.splice(0)) { try { await fn(); } catch (err) { console.error('[db] Ошибка при начальной подготовке данных:', err); } }
    } catch (e) {
      lastSupabaseError = (e && e.message) || String(e);
    }
  }, 10000);
}

// Вызывается один раз при старте сервера (см. await db.initCache() в server.js).
async function initCache() {
  if (!USE_SUPABASE) {
    cache = loadFromFile() || defaultData();
    return true;
  }
  for (let attempt = 1; attempt <= 4; attempt++) {
    try {
      await connectSupabase();
      return true;
    } catch (e) {
      lastSupabaseError = (e && e.message) || String(e);
      console.error(`[db] Supabase недоступен (попытка ${attempt}/4): ${lastSupabaseError}`);
      if (attempt < 4) await sleep(2000 * attempt);
    }
  }
  console.error('[db] Supabase не отвечает. Сервер запущен в режиме ожидания: изменения НЕ принимаются, пока база не подключится — данные не будут затёрты. Проверьте SUPABASE_URL / SUPABASE_SERVICE_KEY и что проект Supabase не на паузе (Dashboard → Resume project).');
  cache = defaultData();
  startReconnectLoop();
  return false;
}

function isReady() { return supabaseReady; }

// Выполнить действие после (позднего) подключения к базе, если на старте её не было.
function onReady(fn) { readyCallbacks.push(fn); }

function status() {
  return {
    storage: USE_SUPABASE ? 'supabase' : 'file',
    ready: supabaseReady,
    unsavedChanges: supabaseDirty,
    lastError: lastSupabaseError
  };
}

// Лёгкий запрос, чтобы бесплатный проект Supabase не ушёл на паузу из-за бездействия.
async function touch() {
  if (!USE_SUPABASE || !supabaseReady) return false;
  try {
    const { error } = await supabase.from('app_data').select('key').eq('key', ROW_KEY).limit(1);
    if (error) throw error;
    return true;
  } catch (e) {
    console.error('[db] Проверочный запрос к Supabase не удался:', (e && e.message) || e);
    return false;
  }
}

// Синхронное чтение — используется во всех маршрутах server.js без изменений.
function load() {
  if (!cache) cache = defaultData(); // защита на случай вызова до initCache()
  return normalize(cache);
}

class DbUnavailableError extends Error {
  constructor() { super('База данных ещё не подключена'); this.code = 'DB_UNAVAILABLE'; }
}

// Обновляет кэш в памяти мгновенно, затем сохраняет и локально, и в Supabase (если настроен).
async function save(data) {
  if (USE_SUPABASE && !supabaseReady) throw new DbUnavailableError();
  cache = data;
  if (WRITE_BEHIND) { schedulePersist(); return; }   // локальный файл в облаке не нужен: диск Render временный
  saveToFile(data);
  await persistToSupabase(data);
}

// Все изменения идут через единую очередь: следующая запись начинается только после
// того, как предыдущая полностью завершилась (включая обращение к Supabase). Без этого
// при параллельных запросах (например, когда много студентов сдают тест одновременно)
// более быстрый поздний запрос мог "долететь" до Supabase раньше более раннего —
// и его результат перезаписывался устаревшими данными, теряя часть обновлений.
let writeQueue = Promise.resolve();

async function update(callback) {
  if (USE_SUPABASE && !supabaseReady) throw new DbUnavailableError();
  const run = writeQueue.then(async () => {
    const data = load();
    const result = callback(data);
    await save(data);
    return result;
  });
  // Даже если эта запись провалится, очередь не должна встать намертво для следующих.
  writeQueue = run.catch(() => {});
  return run;
}

// Полностью заменяет базу данных содержимым бэкапа (тот самый файл из «Скачать бэкап
// базы» в админке). Идёт через ту же очередь записи, что и update() — иначе восстановление
// могло бы столкнуться с параллельной обычной записью и результат оказался бы гонкой.
async function restore(newData) {
  if (USE_SUPABASE && !supabaseReady) throw new DbUnavailableError();
  const run = writeQueue.then(async () => {
    const normalized = normalize(newData);
    // секреты сервера (meta) принадлежат этому серверу, а не файлу бэкапа
    if (cache && cache.meta) normalized.meta = cache.meta;
    await save(normalized);
    return normalized;
  });
  writeQueue = run.catch(() => {});
  return run;
}

// При остановке (деплой/перезапуск на Render присылает SIGTERM) дописываем отложенное в Supabase.
async function finalFlush() {
  flushFileSync();
  if (persistTimer) { clearTimeout(persistTimer); persistTimer = null; }
  if (USE_SUPABASE && supabaseReady && (supabaseDirty || persistedVersion < persistVersion) && cache) {
    try { await Promise.race([upsertOnce(cache), sleep(8000)]); } catch (e) { /* уже ничего не сделать */ }
  }
}


// ==================== ФАЙЛЫ (PDF-материалы для студентов) ====================
// Сами файлы НЕ лежат в основной базе (она целиком отправляется в Supabase при каждой сдаче теста —
// тяжёлые PDF замедлили бы всё). Они хранятся отдельно:
//   облако   — отдельные строки таблицы app_data (key = 'file:<id>'), структура базы не меняется;
//   локально — файлы в папке data/files.
// В основной базе (d.materials) остаётся только описание файла: название, размер, привязка к тестам.
const FILES_DIR = path.join(DATA_DIR, 'files');
const FILE_CACHE_MAX_BYTES = 40 * 1024 * 1024;
const fileCache = new Map();       // id -> Buffer (порядок вставки = порядок вытеснения)
let fileCacheBytes = 0;
const fileInflight = new Map();    // id -> Promise: 30 студентов подряд не вызывают 30 запросов к Supabase

function fileCachePut(id, buf) {
  if (buf.length > FILE_CACHE_MAX_BYTES) return;
  if (fileCache.has(id)) { fileCacheBytes -= fileCache.get(id).length; fileCache.delete(id); }
  fileCache.set(id, buf); fileCacheBytes += buf.length;
  for (const [k, v] of fileCache) {
    if (fileCacheBytes <= FILE_CACHE_MAX_BYTES) break;
    fileCache.delete(k); fileCacheBytes -= v.length;
  }
}
function safeFileId(id) { return typeof id === 'string' && /^[a-z0-9]{6,32}$/.test(id); }

async function putFile(id, buffer) {
  if (!safeFileId(id)) throw new Error('bad file id');
  if (USE_SUPABASE) {
    if (!supabaseReady) throw new DbUnavailableError();
    const { error } = await supabase.from('app_data')
      .upsert({ key: 'file:' + id, value: { b64: buffer.toString('base64') }, updated_at: new Date().toISOString() });
    if (error) throw error;
  } else {
    fs.mkdirSync(FILES_DIR, { recursive: true });
    const tmp = path.join(FILES_DIR, id + '.tmp');
    fs.writeFileSync(tmp, buffer);
    fs.renameSync(tmp, path.join(FILES_DIR, id + '.bin'));
  }
  fileCachePut(id, buffer);
}

async function getFile(id) {
  if (!safeFileId(id)) return null;
  if (fileCache.has(id)) return fileCache.get(id);
  if (fileInflight.has(id)) return fileInflight.get(id);
  const p = (async () => {
    let buf = null;
    if (USE_SUPABASE) {
      if (!supabaseReady) throw new DbUnavailableError();
      const { data, error } = await supabase.from('app_data').select('value').eq('key', 'file:' + id).maybeSingle();
      if (error) throw error;
      if (data && data.value && data.value.b64) buf = Buffer.from(data.value.b64, 'base64');
    } else {
      const f = path.join(FILES_DIR, id + '.bin');
      if (fs.existsSync(f)) buf = fs.readFileSync(f);
    }
    if (buf) fileCachePut(id, buf);
    return buf;
  })().finally(() => fileInflight.delete(id));
  fileInflight.set(id, p);
  return p;
}

async function deleteFile(id) {
  if (!safeFileId(id)) return;
  if (fileCache.has(id)) { fileCacheBytes -= fileCache.get(id).length; fileCache.delete(id); }
  try {
    if (USE_SUPABASE) {
      if (!supabaseReady) return;
      await supabase.from('app_data').delete().eq('key', 'file:' + id);
    } else {
      const f = path.join(FILES_DIR, id + '.bin');
      if (fs.existsSync(f)) fs.unlinkSync(f);
    }
  } catch (e) { console.error('[db] Не удалось удалить файл ' + id + ':', (e && e.message) || e); }
}

module.exports = { putFile, getFile, deleteFile, load, save, update, restore, initCache, isReady, onReady, status, touch, finalFlush, flush: flushFileSync, DATA_DIR, APP_DIR, LOCAL_MODE, USE_SUPABASE, DbUnavailableError };
