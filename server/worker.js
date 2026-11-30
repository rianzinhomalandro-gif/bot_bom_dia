'use strict';

/**
 * Worker dedicado do agendador.
 *
 * Roda o laço de envio sem nenhum servidor HTTP: pode ser iniciado como um
 * processo/contêiner separado (systemd, Docker, PM2) na sua própria VPS. Assim
 * os envios continuam acontecendo mesmo com o painel fora do ar, o editor
 * fechado ou o AppJet indisponível.
 *
 * - Lê agendamentos do banco em DATA_DIR (persistente, montado em volume).
 * - Grava o heartbeat no banco (visível em /api/health do painel) e no arquivo
 *   DATA_DIR/worker-alive, usado pelo healthcheck do contêiner.
 * - Alerta no Telegram quando o próprio laço falha repetidamente.
 * - Encerra de forma limpa no SIGTERM/SIGINT (docker stop, systemctl stop).
 *
 * Uso:
 *   node server/worker.js
 *   DATA_DIR=/dados TELEGRAM_TIMEOUT_MS=8000 node server/worker.js
 */

const fs = require('node:fs');
const path = require('node:path');

const db = require('./db');
const settings = require('./settings');
const scheduler = require('./scheduler');
const alerts = require('./alerts');
const durable = require('./durable');

const ARQUIVO_VIVO = path.join(db.DATA_DIR, 'worker-alive');
const INTERVALO_VIVO_MS = 5000;
const INTERVALO_MONITOR_MS = 60000;
/** Sem heartbeat por mais que isso, o worker avisa que está travado. */
const LIMITE_HEARTBEAT_MS = 180000;

let encerrando = false;
let timerVivo = null;
let timerMonitor = null;

function marcarVivo(estado = 'ativo') {
  try {
    fs.mkdirSync(db.DATA_DIR, { recursive: true });
    fs.writeFileSync(ARQUIVO_VIVO, JSON.stringify({ estado, em: new Date().toISOString(), pid: process.pid }));
  } catch (err) {
    console.error('[worker] não foi possível gravar o arquivo de vida:', err.message);
  }
}

function idadeHeartbeatMs() {
  const heartbeat = settings.obter('worker_heartbeat');
  if (!heartbeat) return null;
  const quando = new Date(heartbeat).getTime();
  if (!Number.isFinite(quando)) return null;
  return Date.now() - quando;
}

async function monitorar() {
  if (encerrando) return;
  const idade = idadeHeartbeatMs();
  if (idade !== null && idade > LIMITE_HEARTBEAT_MS) {
    await alerts.enviarAlerta(
      'worker-parado',
      `O agendador está sem executar há ${Math.round(idade / 60000)} min. Verifique o serviço do worker na hospedagem.`
    );
  }
  const ultimoErro = settings.obter('worker_last_error');
  if (ultimoErro) {
    await alerts.enviarAlerta('worker-erro', `O agendador registrou um erro: ${ultimoErro}`);
  }
}

async function iniciar() {
  process.on('unhandledRejection', (motivo) => {
    console.error('[worker] rejeição não tratada:', (motivo && motivo.stack) || motivo);
  });
  process.on('uncaughtException', (err) => {
    // Registra e continua: um erro isolado não pode parar os envios do dia.
    console.error('[worker] exceção não tratada:', (err && err.stack) || err);
  });

  await db.init();
  // Mesma fonte durável do painel: restaura conexões/agendamentos no boot.
  await durable.iniciar();
  scheduler.iniciar();
  marcarVivo();
  timerVivo = setInterval(marcarVivo, INTERVALO_VIVO_MS);
  timerMonitor = setInterval(() => {
    monitorar().catch((err) => console.error('[worker] monitor:', err.message));
  }, INTERVALO_MONITOR_MS);
  if (typeof timerVivo.unref === 'function') timerVivo.unref();
  if (typeof timerMonitor.unref === 'function') timerMonitor.unref();

  console.log(`[worker] agendador ativo (fuso ${settings.obter('timezone')}, dados em ${db.DATA_DIR})`);
  db.registrarLog('info', 'worker.inicio', `Worker do agendador iniciado (pid ${process.pid}).`);

  const encerrar = (sinal) => {
    if (encerrando) return;
    encerrando = true;
    console.log(`[worker] encerrando (${sinal})...`);
    marcarVivo('encerrando');
    if (timerVivo) clearInterval(timerVivo);
    if (timerMonitor) clearInterval(timerMonitor);
    scheduler.parar();
    try {
      db.registrarLog('info', 'worker.encerrado', `Worker encerrado (${sinal}).`);
    } catch (err) {
      console.error('[worker] falha ao registrar o encerramento:', err.message);
    }
    Promise.resolve(durable.encerrar())
      .catch(() => {})
      .finally(() => {
        try {
          db.fechar();
        } catch (err) {
          console.error('[worker] falha ao encerrar o banco:', err.message);
        }
        process.exit(0);
      });
  };

  process.on('SIGTERM', () => encerrar('SIGTERM'));
  process.on('SIGINT', () => encerrar('SIGINT'));
}

if (require.main === module) {
  iniciar().catch((err) => {
    console.error('[worker] falha ao iniciar', err);
    process.exit(1);
  });
}

module.exports = { iniciar, ARQUIVO_VIVO };
