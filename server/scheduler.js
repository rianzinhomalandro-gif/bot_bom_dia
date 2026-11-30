'use strict';

/**
 * Agendador do servidor.
 *
 * Um único laço no processo do servidor (independente do navegador) verifica a
 * cada 5s se algum agendamento venceu no fuso configurado, cria a execução
 * persistida (protegida por índice único: schedule + conexão + dia, o que
 * impede envio duplicado), envia via API oficial e registra o resultado.
 *
 * - Fuso horário configurável (padrão America/Bahia) por sistema e por agendamento.
 * - Janela de recuperação (grace) para enviar após reinícios do servidor.
 * - Envio em paralelo limitado: vários grupos saem juntos, sem fila lenta.
 * - Execuções presas em 'enviando' (restart/redeploy) voltam para a fila.
 * - Retentativas com espera progressiva, respeitando retry_after do Telegram.
 * - Falhas definitivas (400/401/403) não ficam repetindo.
 * - Heartbeat gravado no banco para monitoramento.
 */

const db = require('./db');
const settings = require('./settings');
const crypto = require('./crypto');
const telegram = require('./telegram');
const time = require('./time');
const alerts = require('./alerts');

const INTERVALO_MS = 5000;
const LIMITE_POR_TICK = 50;
const CONCORRENCIA = 4;
/** Janela mínima de recuperação: se o minuto passou durante um restart, ainda envia. */
const GRACA_MINIMA_MIN = 5;
/** Execução parada em 'enviando' por mais que isso é considerada travada. */
const RUN_TRAVADO_MS = 120000;
const ATRASOS_RETENTATIVA_S = [30, 120, 300, 900, 1800];

const estado = {
  iniciadoEm: null,
  ultimoTickEm: null,
  ultimoErro: null,
  ticks: 0,
  ocupado: false,
  timer: null,
  ultimaLimpeza: 0,
  ultimaExecucao: null,
};

function fusoPadrao(cfg) {
  return time.fusoValido(cfg.timezone) ? cfg.timezone : 'America/Bahia';
}

function lerDias(valor) {
  try {
    const dias = JSON.parse(valor);
    return Array.isArray(dias) ? dias.filter((d) => Number.isInteger(d) && d >= 0 && d <= 6) : [];
  } catch {
    return [];
  }
}

function lerIds(valor) {
  try {
    const ids = JSON.parse(valor);
    return Array.isArray(ids) ? ids.map(Number).filter((n) => Number.isInteger(n) && n > 0) : [];
  } catch {
    return [];
  }
}

/**
 * Cria as execuções do dia para agendamentos vencidos dentro da janela de
 * recuperação. Retorna quantas execuções foram criadas.
 */
function criarExecucoesDevidas(agora, cfg) {
  const graca = Math.max(Number(cfg.grace_minutes) || 0, GRACA_MINIMA_MIN);
  const tzPadrao = fusoPadrao(cfg);
  const agendamentos = db.all('SELECT * FROM schedules WHERE active = 1');
  let criados = 0;

  for (const agendamento of agendamentos) {
    try {
      const tz = agendamento.timezone && time.fusoValido(agendamento.timezone) ? agendamento.timezone : tzPadrao;
      const dias = lerDias(agendamento.days);
      const partes = time.partesLocais(agora, tz);
      if (dias.length && !dias.includes(partes.diaSemana)) continue;

      const [hora, minuto] = String(agendamento.time_hhmm).split(':').map(Number);
      if (!Number.isInteger(hora) || !Number.isInteger(minuto)) continue;
      if (hora < 0 || hora > 23 || minuto < 0 || minuto > 59) continue;

      const diferenca = partes.minutosDoDia - (hora * 60 + minuto);
      if (diferenca < 0 || diferenca > graca) continue;

      const instante = time.localParaUtc(partes.ano, partes.mes, partes.dia, hora, minuto, tz);
      const criadoEm = new Date(agendamento.created_at);
      // Não dispara retroativamente um agendamento criado depois do horário,
      // mas permite quando a criação aconteceu dentro do mesmo minuto do
      // horário (ex.: criado às 07:00:40 para as 07:00 deve enviar hoje).
      if (Number.isFinite(criadoEm.getTime()) && criadoEm.getTime() > instante.getTime() + 59_999) continue;

      for (const conexaoId of lerIds(agendamento.connection_ids)) {
        const conexao = db.get('SELECT id, name, chat_id FROM connections WHERE id = ?', [conexaoId]);
        if (!conexao) continue;
        const existente = db.get(
          'SELECT id FROM runs WHERE schedule_id = ? AND connection_id = ? AND run_date = ?',
          [agendamento.id, conexao.id, partes.chaveData]
        );
        if (existente) continue;

        const agoraIso = agora.toISOString();
        db.run(
          `INSERT INTO runs (
             schedule_id, schedule_name, connection_id, connection_name, chat_id, message, bold,
             run_date, scheduled_time, scheduled_at, status, source, attempts, next_attempt_at,
             created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pendente', 'agendador', 0, ?, ?, ?)`,
          [
            agendamento.id,
            agendamento.name,
            conexao.id,
            conexao.name,
            conexao.chat_id,
            agendamento.message,
            agendamento.bold ? 1 : 0,
            partes.chaveData,
            agendamento.time_hhmm,
            instante.toISOString(),
            agoraIso,
            agoraIso,
            agoraIso,
          ]
        );
        criados += 1;
      }
    } catch (err) {
      db.registrarLog('error', 'agendador.criar_execucao', `Falha ao avaliar agendamento ${agendamento.id}: ${err.message}`);
    }
  }
  return criados;
}

function atualizarConexao(conexaoId, campos) {
  const sets = [];
  const params = [];
  for (const [chave, valor] of Object.entries(campos)) {
    sets.push(`${chave} = ?`);
    params.push(valor);
  }
  sets.push('updated_at = ?');
  params.push(new Date().toISOString());
  params.push(conexaoId);
  db.run(`UPDATE connections SET ${sets.join(', ')} WHERE id = ?`, params);
}

/** Reserva a execução de forma atômica: true só para quem realmente a pegou. */
function reservarExecucao(id) {
  return (
    db.runChanges(
      "UPDATE runs SET status = 'enviando', updated_at = ? WHERE id = ? AND status IN ('pendente', 'tentando_novamente')",
      [new Date().toISOString(), id]
    ) > 0
  );
}

/**
 * Devolve para a fila as execuções que ficaram presas em 'enviando' porque o
 * processo caiu no meio do envio (redeploy, restart, OOM). Sem isso a mensagem
 * daquele horário nunca mais sairia.
 */
function recuperarTravados(agora = new Date()) {
  const limite = new Date(agora.getTime() - RUN_TRAVADO_MS).toISOString();
  const recuperados = db.runChanges(
    "UPDATE runs SET status = 'pendente', updated_at = ? WHERE status = 'enviando' AND updated_at <= ?",
    [agora.toISOString(), limite]
  );
  if (recuperados) {
    db.registrarLog('warn', 'agendador.recuperacao', `${recuperados} execução(ões) travada(s) voltaram para a fila.`);
  }
  return recuperados;
}

/** Envia uma execução já reservada e grava o resultado real. */
async function processarExecucao(execucao, maxTentativas) {
  let token;
  try {
    token = crypto.descriptografar(execucao.token_enc);
  } catch (err) {
    finalizarErro(execucao, `Não foi possível ler o token da conexão: ${err.message}`);
    alerts
      .enviarAlerta(
        `token-${execucao.connection_id}`,
        `Não foi possível ler o token da conexão "${execucao.conexao_nome || execucao.connection_name}". Reenvie o token em Conexões.`
      )
      .catch(() => {});
    return 'falha';
  }

  const chatId = execucao.chat_id || execucao.conexao_chat_id;
  const resultado = await telegram.enviarMensagem(token, chatId, execucao.message, execucao.bold !== 0);
  const agoraIso = new Date().toISOString();

  if (resultado.ok) {
    db.run(
      `UPDATE runs
          SET status = 'enviada', attempts = attempts + 1, sent_at = ?, telegram_message_id = ?,
              api_response = ?, error = NULL, next_attempt_at = NULL, updated_at = ?
        WHERE id = ?`,
      [
        agoraIso,
        resultado.messageId ? String(resultado.messageId) : null,
        JSON.stringify(resultado.resposta || {}).slice(0, 2000),
        agoraIso,
        execucao.id,
      ]
    );
    atualizarConexao(execucao.connection_id, {
      status: 'ok',
      last_check_at: agoraIso,
      last_error: null,
    });
    return 'enviado';
  }

  const tentativas = Number(execucao.attempts || 0) + 1;
  const erro = resultado.erro || 'Falha desconhecida no envio';
  atualizarConexao(execucao.connection_id, {
    last_error: String(erro).slice(0, 500),
  });

  if (resultado.permanente || tentativas >= maxTentativas) {
    finalizarErro(execucao, erro, tentativas, resultado.resposta);
    alerts
      .enviarAlerta(
        `falha-${execucao.connection_id}`,
        `Falha ao enviar "${execucao.schedule_name}" para "${execucao.conexao_nome || execucao.connection_name}": ${erro}`
      )
      .catch(() => {});
    return 'falha';
  }

  let atrasoSegundos = ATRASOS_RETENTATIVA_S[Math.min(tentativas - 1, ATRASOS_RETENTATIVA_S.length - 1)];
  if (resultado.retryAfter) {
    atrasoSegundos = Math.max(atrasoSegundos, Number(resultado.retryAfter) || 0);
  }
  const proxima = new Date(Date.now() + atrasoSegundos * 1000).toISOString();
  db.run(
    `UPDATE runs
        SET status = 'tentando_novamente', attempts = ?, error = ?, api_response = ?,
            next_attempt_at = ?, updated_at = ?
      WHERE id = ?`,
    [
      tentativas,
      String(erro).slice(0, 1000),
      JSON.stringify(resultado.resposta || {}).slice(0, 2000),
      proxima,
      agoraIso,
      execucao.id,
    ]
  );
  db.registrarLog('warn', 'agendador.retentativa', `Execução ${execucao.id} falhou (${erro}). Nova tentativa em ${atrasoSegundos}s.`);
  return 'falha';
}

/** Processa a fila de execuções pendentes/em retentativa. */
async function processarFila(agora, cfg) {
  const maxTentativas = Number(cfg.max_attempts) || 5;
  const devidos = db.all(
    `SELECT r.*, c.token_enc, c.chat_id AS conexao_chat_id, c.name AS conexao_nome
       FROM runs r
       JOIN connections c ON c.id = r.connection_id
      WHERE r.status IN ('pendente', 'tentando_novamente')
        AND (r.next_attempt_at IS NULL OR r.next_attempt_at <= ?)
      ORDER BY r.scheduled_at ASC, r.id ASC
      LIMIT ?`,
    [agora.toISOString(), LIMITE_POR_TICK]
  );

  let enviados = 0;
  let falhas = 0;
  let ignorados = 0;

  for (let i = 0; i < devidos.length; i += CONCORRENCIA) {
    const lote = devidos.slice(i, i + CONCORRENCIA);
    const resultados = await Promise.all(
      lote.map(async (execucao) => {
        if (!reservarExecucao(execucao.id)) return 'ignorado';
        return processarExecucao(execucao, maxTentativas);
      })
    );
    for (const resultado of resultados) {
      if (resultado === 'enviado') enviados += 1;
      else if (resultado === 'falha') falhas += 1;
      else ignorados += 1;
    }
  }

  return { enviados, falhas, ignorados };
}

function finalizarErro(execucao, erro, tentativas, resposta) {
  const agoraIso = new Date().toISOString();
  db.run(
    `UPDATE runs
        SET status = 'erro', attempts = ?, error = ?, api_response = ?, next_attempt_at = NULL, updated_at = ?
      WHERE id = ?`,
    [
      tentativas != null ? tentativas : Number(execucao.attempts || 0) + 1,
      String(erro).slice(0, 1000),
      resposta ? JSON.stringify(resposta).slice(0, 2000) : null,
      agoraIso,
      execucao.id,
    ]
  );
  db.registrarLog('error', 'agendador.erro', `Execução ${execucao.id} marcada como ERRO: ${erro}`);
}

async function tick(agora = new Date()) {
  if (estado.ocupado) return { ocupado: true };
  estado.ocupado = true;
  const resumo = { criados: 0, enviados: 0, falhas: 0, ignorados: 0 };
  try {
    const cfg = settings.lerTodas();
    if (cfg.automation_enabled === '1') {
      resumo.recuperados = recuperarTravados(agora);
      resumo.criados = criarExecucoesDevidas(agora, cfg);
      const resultado = await processarFila(agora, cfg);
      resumo.enviados = resultado.enviados;
      resumo.falhas = resultado.falhas;
      resumo.ignorados = resultado.ignorados;
    } else {
      resumo.automacaoDesativada = true;
    }

    if (Date.now() - estado.ultimaLimpeza > 3600000) {
      estado.ultimaLimpeza = Date.now();
      const removidos = db.limparHistoricoAntigo(Number(cfg.retention_days) || 0);
      if (removidos) db.registrarLog('info', 'manutencao.historico', `${removidos} registros antigos removidos.`);
    }

    estado.ticks += 1;
    estado.ultimoTickEm = new Date().toISOString();
    estado.ultimoErro = null;
    settings.definir('worker_heartbeat', estado.ultimoTickEm);
    settings.definir('worker_ticks', estado.ticks);
    settings.definir('worker_last_error', '');
  } catch (err) {
    estado.ultimoErro = err.message;
    settings.definir('worker_last_error', err.message);
    db.registrarLog('error', 'agendador.tick', err.message);
    alerts.enviarAlerta('agendador-tick', `O laço do agendador falhou: ${err.message}`).catch(() => {});
  } finally {
    estado.ocupado = false;
    estado.ultimaExecucao = resumo;
  }
  return resumo;
}

function iniciar() {
  if (estado.timer) return estado;
  estado.iniciadoEm = new Date().toISOString();
  settings.definir('worker_started_at', estado.iniciadoEm);
  db.registrarLog('info', 'agendador.inicio', 'Agendador iniciado no servidor.');
  const ciclo = async () => {
    try {
      await tick();
    } catch (err) {
      console.error('[agendador]', err.message);
    }
    estado.timer = setTimeout(ciclo, INTERVALO_MS);
    if (typeof estado.timer.unref === 'function') estado.timer.unref();
  };
  ciclo();
  return estado;
}

function parar() {
  if (estado.timer) {
    clearTimeout(estado.timer);
    estado.timer = null;
  }
}

function estadoWorker() {
  const heartbeat = settings.obter('worker_heartbeat');
  const idade = heartbeat ? Date.now() - new Date(heartbeat).getTime() : null;
  return {
    ativo: idade !== null && idade < 90000,
    iniciadoEm: settings.obter('worker_started_at') || estado.iniciadoEm,
    ultimoTickEm: heartbeat || estado.ultimoTickEm,
    ticks: Number(settings.obter('worker_ticks')) || estado.ticks,
    ultimoErro: settings.obter('worker_last_error') || estado.ultimoErro || null,
    intervaloMs: INTERVALO_MS,
    ultimaExecucao: estado.ultimaExecucao,
  };
}

/** Próximos envios calculados no fuso configurado. */
function proximosEnvios(cfg, agora = new Date(), limite = 6) {
  const tzPadrao = fusoPadrao(cfg);
  const agendamentos = db.all('SELECT * FROM schedules WHERE active = 1');
  const lista = [];
  for (const agendamento of agendamentos) {
    const tz = agendamento.timezone && time.fusoValido(agendamento.timezone) ? agendamento.timezone : tzPadrao;
    const [hora, minuto] = String(agendamento.time_hhmm).split(':').map(Number);
    if (!Number.isInteger(hora) || !Number.isInteger(minuto)) continue;
    const dias = lerDias(agendamento.days);
    const proxima = time.proximaOcorrencia({ hora, minuto, dias, tz }, agora);
    if (!proxima) continue;
    const ids = lerIds(agendamento.connection_ids);
    lista.push({
      scheduleId: agendamento.id,
      nome: agendamento.name,
      horario: agendamento.time_hhmm,
      timezone: tz,
      mensagem: agendamento.message,
      conexoes: ids.length,
      proximoEnvio: proxima.toISOString(),
      proximoEnvioLocal: time.formatarNoFuso(proxima, tz),
    });
  }
  lista.sort((a, b) => new Date(a.proximoEnvio) - new Date(b.proximoEnvio));
  return lista.slice(0, limite);
}

module.exports = {
  iniciar,
  parar,
  tick,
  criarExecucoesDevidas,
  processarFila,
  recuperarTravados,
  proximosEnvios,
  estadoWorker,
  INTERVALO_MS,
};
