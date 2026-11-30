'use strict';

/**
 * Camada de persistência.
 *
 * Usa SQLite (via sql.js / WASM) gravado em arquivo no servidor. Não depende de
 * módulos nativos, então roda igual em qualquer imagem Linux. Cada mutação é
 * persistida em disco (escrita atômica: arquivo temporário + rename), de modo
 * que agendamentos, conexões e histórico sobrevivem a reinícios do processo.
 */

const fs = require('node:fs');
const path = require('node:path');
const initSqlJs = require('sql.js');

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
const DB_FILE = path.join(DATA_DIR, 'automacao-telegram.sqlite');
const TMP_FILE = `${DB_FILE}.tmp`;

let SQL = null;
let db = null;
let initialized = false;
let flushTimer = null;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS connections (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  token_enc TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  bot_username TEXT,
  chat_title TEXT,
  status TEXT NOT NULL DEFAULT 'nao_verificada',
  last_check_at TEXT,
  last_error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS schedules (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  message TEXT NOT NULL,
  time_hhmm TEXT NOT NULL,
  connection_ids TEXT NOT NULL,
  days TEXT NOT NULL,
  bold INTEGER NOT NULL DEFAULT 1,
  active INTEGER NOT NULL DEFAULT 1,
  timezone TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  schedule_id INTEGER,
  schedule_name TEXT,
  connection_id INTEGER,
  connection_name TEXT,
  chat_id TEXT,
  message TEXT NOT NULL,
  bold INTEGER NOT NULL DEFAULT 1,
  run_date TEXT NOT NULL,
  scheduled_time TEXT NOT NULL,
  scheduled_at TEXT NOT NULL,
  status TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT 'agendador',
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TEXT,
  sent_at TEXT,
  error TEXT,
  api_response TEXT,
  telegram_message_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_runs_unico ON runs (schedule_id, connection_id, run_date);
CREATE INDEX IF NOT EXISTS idx_runs_status ON runs (status);
CREATE INDEX IF NOT EXISTS idx_runs_agendado ON runs (scheduled_at);
CREATE INDEX IF NOT EXISTS idx_runs_enviado ON runs (sent_at);

CREATE TABLE IF NOT EXISTS logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  level TEXT NOT NULL,
  event TEXT NOT NULL,
  message TEXT,
  meta TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_logs_criado ON logs (created_at);
`;

function normalizarParametros(params) {
  return (params || []).map((valor) => {
    if (valor === undefined) return null;
    if (typeof valor === 'boolean') return valor ? 1 : 0;
    if (valor instanceof Date) return valor.toISOString();
    return valor;
  });
}

async function init() {
  if (initialized) return db;
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const wasmDir = path.dirname(require.resolve('sql.js'));
  SQL = await initSqlJs({ locateFile: () => path.join(wasmDir, 'sql-wasm.wasm') });
  db = fs.existsSync(DB_FILE)
    ? new SQL.Database(fs.readFileSync(DB_FILE))
    : new SQL.Database();
  db.run(SCHEMA);
  initialized = true;
  persistNow();
  return db;
}

function persistNow() {
  if (!db) return;
  const dados = Buffer.from(db.export());
  fs.writeFileSync(TMP_FILE, dados);
  fs.renameSync(TMP_FILE, DB_FILE);
}

/** Agrupa várias mutações próximas em uma única escrita em disco. */
function agendarPersistencia() {
  if (flushTimer) return;
  flushTimer = setTimeout(() => {
    flushTimer = null;
    try {
      persistNow();
    } catch (err) {
      console.error('[db] falha ao persistir', err.message);
    }
  }, 200);
  if (typeof flushTimer.unref === 'function') flushTimer.unref();
}

function all(sql, params = []) {
  const stmt = db.prepare(sql);
  try {
    stmt.bind(normalizarParametros(params));
    const linhas = [];
    while (stmt.step()) linhas.push(stmt.getAsObject());
    return linhas;
  } finally {
    stmt.free();
  }
}

function get(sql, params = []) {
  return all(sql, params)[0] || null;
}

function run(sql, params = []) {
  const stmt = db.prepare(sql);
  try {
    stmt.bind(normalizarParametros(params));
    stmt.step();
  } finally {
    stmt.free();
  }
  agendarPersistencia();
  return get('SELECT last_insert_rowid() AS id').id;
}

/**
 * Executa uma mutação e devolve o número real de linhas afetadas.
 *
 * `last_insert_rowid()` não serve para UPDATE: ele devolve o último id
 * inserido na conexão (nunca 0), o que fazia a proteção contra envio
 * duplicado acreditar que sempre havia conseguido reservar a execução.
 */
function runChanges(sql, params = []) {
  const stmt = db.prepare(sql);
  try {
    stmt.bind(normalizarParametros(params));
    stmt.step();
  } finally {
    stmt.free();
  }
  agendarPersistencia();
  return db.getRowsModified();
}

function exec(sql) {
  db.run(sql);
  agendarPersistencia();
}

function registrarLog(level, event, message, meta) {
  try {
    run(
      'INSERT INTO logs (level, event, message, meta, created_at) VALUES (?, ?, ?, ?, ?)',
      [level, event, message || null, meta ? JSON.stringify(meta).slice(0, 2000) : null, new Date().toISOString()]
    );
  } catch (err) {
    console.error('[db] falha ao registrar log', err.message);
  }
}

function limparHistoricoAntigo(dias) {
  if (!dias || dias <= 0) return 0;
  const limite = new Date(Date.now() - dias * 86400000).toISOString();
  const total = get('SELECT COUNT(*) AS total FROM runs WHERE created_at < ?', [limite]);
  if (!total || !total.total) return 0;
  run('DELETE FROM runs WHERE created_at < ?', [limite]);
  run('DELETE FROM logs WHERE created_at < ?', [limite]);
  return total.total;
}

function fechar() {
  if (flushTimer) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  persistNow();
}

process.on('exit', () => {
  try {
    fechar();
  } catch {
    /* processo já encerrando */
  }
});

module.exports = {
  DB_FILE,
  DATA_DIR,
  init,
  all,
  get,
  run,
  runChanges,
  exec,
  registrarLog,
  limparHistoricoAntigo,
  persistNow,
  fechar,
};
