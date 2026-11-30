'use strict';

/**
 * Camada de persistência.
 *
 * Usa SQLite (via sql.js / WASM) gravado em arquivo no servidor. Não depende de
 * módulos nativos, então roda igual em qualquer imagem Linux. Cada mutação é
 * persistida em disco (escrita atômica: arquivo temporário + rename), de modo
 * que agendamentos, conexões e histórico sobrevivem a reinícios do processo.
 *
 * Suporte a múltiplos processos (servidor web + worker do agendador em
 * contêineres/processos separados, ambos apontando para o mesmo DATA_DIR):
 * como o sql.js mantém o banco em memória, cada mutação
 *   1. adquire um lock de arquivo (automacao-telegram.sqlite.lock),
 *   2. recarrega o arquivo se outro processo gravou depois da última leitura,
 *   3. aplica a mudança e grava em disco de forma atômica.
 * Sem esse cuidado, o último processo a gravar apagaria as alterações do outro
 * (por exemplo, um agendamento criado no painel desapareceria do worker).
 */

const fs = require('node:fs');
const path = require('node:path');
const initSqlJs = require('sql.js');

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
const DB_FILE = path.join(DATA_DIR, 'automacao-telegram.sqlite');
const TMP_FILE = `${DB_FILE}.tmp`;
const LOCK_FILE = `${DB_FILE}.lock`;
const LOCK_VALIDADE_MS = 15000;
const LOCK_ESPERA_MAX_MS = 5000;

let SQL = null;
let db = null;
let initialized = false;
let lastMtimeMs = 0;
/** Desligado enquanto aplicamos um snapshot remoto, para não reenviar em laço. */
let notificar = true;
const ouvintesPersistencia = [];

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

/** Espera síncrona curta: usada apenas enquanto outro processo segura o lock. */
function dormirSync(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    const fim = Date.now() + ms;
    while (Date.now() < fim) {
      /* espera ocupada quando Atomics não está disponível */
    }
  }
}

function mtime() {
  try {
    return fs.statSync(DB_FILE).mtimeMs;
  } catch {
    return 0;
  }
}

/** Executa `fn` com posse exclusiva do arquivo do banco entre processos. */
function comLock(fn) {
  const inicio = Date.now();
  for (;;) {
    try {
      const fd = fs.openSync(LOCK_FILE, 'wx');
      try {
        fs.writeSync(fd, String(process.pid));
      } finally {
        fs.closeSync(fd);
      }
      break;
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      try {
        // Lock órfão de um processo que morreu (restart, OOM, kill -9).
        if (Date.now() - fs.statSync(LOCK_FILE).mtimeMs > LOCK_VALIDADE_MS) {
          fs.unlinkSync(LOCK_FILE);
          continue;
        }
      } catch {
        // O lock desapareceu entre o erro e o stat: tenta de novo.
      }
      if (Date.now() - inicio > LOCK_ESPERA_MAX_MS) {
        throw new Error('Banco ocupado: outro processo mantém o lock há mais de 5s.');
      }
      dormirSync(10);
    }
  }
  try {
    return fn();
  } finally {
    try {
      fs.unlinkSync(LOCK_FILE);
    } catch {
      /* lock já removido */
    }
  }
}

/** Recarrega do disco quando outro processo gravou depois da nossa última leitura. */
function sincronizar() {
  if (!db) return;
  const atual = mtime();
  if (!atual || atual <= lastMtimeMs) return;
  try {
    const carregado = new SQL.Database(fs.readFileSync(DB_FILE));
    carregado.run(SCHEMA);
    const anterior = db;
    db = carregado;
    lastMtimeMs = atual;
    try {
      anterior.close();
    } catch {
      /* banco anterior já liberado */
    }
  } catch (err) {
    console.error('[db] falha ao recarregar o arquivo do banco', err.message);
  }
}

async function init() {
  if (initialized) return db;
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const wasmDir = path.dirname(require.resolve('sql.js'));
  SQL = await initSqlJs({ locateFile: () => path.join(wasmDir, 'sql-wasm.wasm') });
  comLock(() => {
    db = fs.existsSync(DB_FILE) ? new SQL.Database(fs.readFileSync(DB_FILE)) : new SQL.Database();
    db.run(SCHEMA);
    persistNow();
  });
  initialized = true;
  return db;
}

function persistNow() {
  if (!db) return;
  const dados = Buffer.from(db.export());
  fs.writeFileSync(TMP_FILE, dados);
  fs.renameSync(TMP_FILE, DB_FILE);
  lastMtimeMs = mtime();
  if (!notificar) return;
  for (const ouvinte of ouvintesPersistencia) {
    try {
      ouvinte();
    } catch (err) {
      console.error('[db] ouvinte de persistência falhou', err.message);
    }
  }
}

/**
 * Registra um ouvinte chamado depois de cada gravação bem-sucedida.
 * É assim que a persistência durável (server/durable.js) sabe que precisa
 * enviar o snapshot para fora do contêiner.
 */
function aoPersistir(fn) {
  if (typeof fn !== 'function') return () => {};
  ouvintesPersistencia.push(fn);
  return () => {
    const indice = ouvintesPersistencia.indexOf(fn);
    if (indice >= 0) ouvintesPersistencia.splice(indice, 1);
  };
}

/** Bytes do banco atual, usados no snapshot durável. */
function exportarBytes() {
  if (!db) throw new Error('Banco não inicializado.');
  return Buffer.from(db.export());
}

/**
 * Substitui o conteúdo do banco (restauração de snapshot remoto no boot).
 * Grava o arquivo de forma atômica e recarrega o banco em memória.
 */
function substituirConteudo(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) throw new Error('Conteúdo de banco inválido.');
  return comLock(() => {
    notificar = false;
    try {
      fs.mkdirSync(DATA_DIR, { recursive: true });
      fs.writeFileSync(TMP_FILE, buffer);
      fs.renameSync(TMP_FILE, DB_FILE);
      const carregado = new SQL.Database(fs.readFileSync(DB_FILE));
      carregado.run(SCHEMA);
      const anterior = db;
      db = carregado;
      lastMtimeMs = mtime();
      persistNow();
      try {
        anterior.close();
      } catch {
        /* banco anterior já liberado */
      }
    } finally {
      notificar = true;
    }
  });
}

function consultar(sql, params = []) {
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

function all(sql, params = []) {
  sincronizar();
  return consultar(sql, params);
}

function get(sql, params = []) {
  return all(sql, params)[0] || null;
}

/** Aplica a mutação com o banco sincronizado e grava imediatamente em disco. */
function mutar(sql, params) {
  return comLock(() => {
    sincronizar();
    const stmt = db.prepare(sql);
    try {
      stmt.bind(normalizarParametros(params));
      stmt.step();
    } finally {
      stmt.free();
    }
    return null;
  });
}

function run(sql, params = []) {
  return comLock(() => {
    sincronizar();
    const stmt = db.prepare(sql);
    try {
      stmt.bind(normalizarParametros(params));
      stmt.step();
    } finally {
      stmt.free();
    }
    const id = consultar('SELECT last_insert_rowid() AS id')[0].id;
    persistNow();
    return id;
  });
}

/**
 * Executa uma mutação e devolve o número real de linhas afetadas.
 *
 * `last_insert_rowid()` não serve para UPDATE: ele devolve o último id
 * inserido na conexão (nunca 0), o que fazia a proteção contra envio
 * duplicado acreditar que sempre havia conseguido reservar a execução.
 */
function runChanges(sql, params = []) {
  return comLock(() => {
    sincronizar();
    const stmt = db.prepare(sql);
    try {
      stmt.bind(normalizarParametros(params));
      stmt.step();
    } finally {
      stmt.free();
    }
    const alteradas = db.getRowsModified();
    persistNow();
    return alteradas;
  });
}

function exec(sql) {
  comLock(() => {
    sincronizar();
    db.run(sql);
    persistNow();
  });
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
  try {
    comLock(() => persistNow());
  } catch (err) {
    // Diretório já removido (testes/encerramento antecipado): nada a gravar.
    if (!err || err.code !== 'ENOENT') {
      console.error('[db] falha ao gravar no encerramento', err.message);
    }
  }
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
  aoPersistir,
  exportarBytes,
  substituirConteudo,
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
