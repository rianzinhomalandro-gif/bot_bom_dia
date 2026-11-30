'use strict';

const path = require('node:path');
const fs = require('node:fs');
const express = require('express');

const db = require('./db');
const settings = require('./settings');
const crypto = require('./crypto');
const telegram = require('./telegram');
const scheduler = require('./scheduler');
const auth = require('./auth');
const time = require('./time');
const durable = require('./durable');

/**
 * O laço do agendador pode ser desligado neste processo quando um worker
 * dedicado (server/worker.js) ou um cron externo assume os envios. Os dois
 * caminhos usam o mesmo scheduler, então a lógica de envio é idêntica.
 */
function agendadorInternoAtivo() {
  return String(process.env.DISABLE_INTERNAL_SCHEDULER || '') !== '1';
}

const app = express();
app.set('trust proxy', true);
app.disable('x-powered-by');
app.use(express.json({ limit: '512kb' }));

/**
 * Express 4 não captura rejeições de handlers async. Sem isso, uma falha no
 * envio derruba o processo e o proxy responde uma página HTML — que o painel
 * mostra como "Resposta inválida do servidor". Aqui cada rota registrada passa a
 * entregar qualquer erro ao tratador JSON no final do arquivo.
 */
for (const metodo of ['get', 'post', 'put', 'delete', 'patch']) {
  const registrar = app[metodo].bind(app);
  app[metodo] = (caminho, ...handlers) =>
    registrar(
      caminho,
      ...handlers.map((handler) => {
        if (typeof handler !== 'function' || handler.length >= 4) return handler;
        return (req, res, next) => {
          try {
            const retorno = handler(req, res, next);
            if (retorno && typeof retorno.then === 'function') retorno.catch(next);
          } catch (err) {
            next(err);
          }
        };
      })
    );
}

const PORTA = Number(process.env.PORT) || 3000;
const INICIADO_EM = Date.now();

/* ------------------------------------------------------------------ */
/* Validação                                                          */
/* ------------------------------------------------------------------ */

const REGRA_HORARIO = /^([01]\d|2[0-3]):[0-5]\d$/;
const REGRA_CHAT = /^(-?\d{5,20}|@[A-Za-z][A-Za-z0-9_]{3,})$/;

function texto(valor, max = 200) {
  return String(valor == null ? '' : valor).trim().slice(0, max);
}

function erro(res, status, mensagem) {
  return res.status(status).json({ ok: false, erro: mensagem });
}

function validarConexao(body, { exigirToken }) {
  // Aceita tanto o contrato interno (nome/chatId) quanto os apelidos name/chat_id.
  const nome = texto(body.nome ?? body.name, 120);
  const chatId = texto(body.chatId ?? body.chat_id, 60);
  const token = texto(body.token, 200);
  const erros = [];
  if (!nome) erros.push('Informe um nome para a conexão.');
  if (!REGRA_CHAT.test(chatId)) {
    erros.push('ID do chat inválido. Use algo como -1001234567890 ou @meugrupo.');
  }
  if (exigirToken && !crypto.tokenValido(token)) {
    erros.push('Token do bot inválido. Formato esperado: 123456789:AA...');
  }
  if (token && !crypto.tokenValido(token)) {
    erros.push('Token do bot inválido. Formato esperado: 123456789:AA...');
  }
  return { nome, chatId, token, erros };
}

function normalizarDias(valor) {
  const lista = Array.isArray(valor) ? valor : [0, 1, 2, 3, 4, 5, 6];
  const dias = [...new Set(lista.map(Number).filter((d) => Number.isInteger(d) && d >= 0 && d <= 6))].sort();
  return dias.length ? dias : [0, 1, 2, 3, 4, 5, 6];
}

function idsConexoesValidos(valor) {
  const ids = Array.isArray(valor) ? valor.map(Number) : [];
  const unicos = [...new Set(ids.filter((n) => Number.isInteger(n) && n > 0))];
  return unicos.filter((id) => db.get('SELECT id FROM connections WHERE id = ?', [id]));
}

function validarAgendamento(body, { parcial = false } = {}) {
  const erros = [];
  const dados = {};

  if (!parcial || body.name !== undefined) {
    const nome = texto(body.name, 120);
    if (!nome) erros.push('Informe um nome para o agendamento.');
    dados.name = nome;
  }
  if (!parcial || body.message !== undefined) {
    const mensagem = String(body.message == null ? '' : body.message).replace(/\r\n/g, '\n').trim();
    if (!mensagem) erros.push('Escreva a mensagem que será enviada.');
    else if (mensagem.length > 4000) erros.push('A mensagem deve ter no máximo 4000 caracteres.');
    dados.message = mensagem;
  }
  if (!parcial || body.time !== undefined) {
    const horario = texto(body.time, 5);
    if (!REGRA_HORARIO.test(horario)) erros.push('Horário inválido. Use HH:MM (00:00 até 23:59).');
    dados.time_hhmm = horario;
  }
  if (!parcial || body.connection_ids !== undefined) {
    const ids = idsConexoesValidos(body.connection_ids);
    if (!ids.length) erros.push('Selecione ao menos um grupo/conexão conectado.');
    dados.connection_ids = ids;
  }
  if (!parcial || body.days !== undefined) {
    dados.days = normalizarDias(body.days);
  }
  if (!parcial || body.bold !== undefined) {
    dados.bold = body.bold === undefined ? 1 : body.bold ? 1 : 0;
  }
  if (!parcial || body.active !== undefined) {
    dados.active = body.active === undefined ? 1 : body.active ? 1 : 0;
  }
  if (!parcial || body.timezone !== undefined) {
    const tz = texto(body.timezone, 60);
    if (tz && !time.fusoValido(tz)) erros.push('Fuso horário inválido para o agendamento.');
    dados.timezone = tz || null;
  }
  return { dados, erros };
}

function conexaoPublica(linha) {
  return {
    id: linha.id,
    name: linha.name,
    chat_id: linha.chat_id,
    bot_username: linha.bot_username,
    chat_title: linha.chat_title,
    status: linha.status,
    last_check_at: linha.last_check_at,
    last_error: linha.last_error,
    token_mascarado: '••••••••',
    created_at: linha.created_at,
    updated_at: linha.updated_at,
  };
}

/* ------------------------------------------------------------------ */
/* Rotas públicas                                                     */
/* ------------------------------------------------------------------ */

app.get('/api/health', (req, res) => {
  const cfg = settings.lerTodas();
  res.json({
    ok: true,
    servico: 'automacao-telegram',
    uptimeSegundos: Math.round((Date.now() - INICIADO_EM) / 1000),
    timezone: cfg.timezone,
    agendadorInterno: agendadorInternoAtivo(),
    cronExternoConfigurado: Boolean(String(process.env.CRON_SECRET || '').trim()),
    automacaoAtiva: cfg.automation_enabled === '1',
    worker: scheduler.estadoWorker(),
    ultimoHeartbeat: cfg.worker_heartbeat || null,
    persistencia: durable.estado(),
  });
});

/**
 * Status da persistência durável: informa se conexões e agendamentos estão
 * gravados fora do contêiner ("durable") ou apenas no disco local (efêmero).
 */
app.get('/api/persistence', (req, res) => {
  res.json({ ok: true, persistencia: durable.estado() });
});

/** Força o envio imediato do snapshot (útil antes de uma publicação). */
app.post('/api/persistence/sync', async (req, res) => {
  const resultado = await durable.sincronizarAgora();
  if (!resultado.ok) return erro(res, 502, resultado.erro || 'Falha ao gravar o snapshot durável.');
  res.json({ ok: true, versao: resultado.versao, persistencia: durable.estado() });
});

app.get('/api/auth/session', auth.sessao);
app.post('/api/auth/login', auth.login);
app.post('/api/auth/logout', auth.logout);

/**
 * Endpoint para cron externo (mantém a automação viva 24/7).
 *
 * Aceita POST ou GET para funcionar com qualquer serviço de cron (cron-job.org,
 * UptimeRobot, GitHub Actions, cron do sistema com curl). Autentica por
 * x-cron-key, ?key= ou Authorization: Bearer <CRON_SECRET>.
 */
const tickCron = async (req, res) => {
  const segredo = String(process.env.CRON_SECRET || '').trim();
  if (!segredo) return erro(res, 403, 'CRON_SECRET não configurado no servidor.');
  const autorizacao = String(req.headers.authorization || '');
  const bearer = autorizacao.toLowerCase().startsWith('bearer ') ? autorizacao.slice(7).trim() : '';
  const enviado = String(req.headers['x-cron-key'] || req.query.key || bearer || '');
  if (enviado !== segredo) return erro(res, 401, 'Chave de cron inválida.');
  const resumo = await scheduler.tick();
  return res.json({ ok: true, resumo, worker: scheduler.estadoWorker() });
};
app.post('/api/cron/tick', tickCron);
app.get('/api/cron/tick', tickCron);

app.use('/api', auth.exigirAutenticacao);

/* ------------------------------------------------------------------ */
/* Painel                                                             */
/* ------------------------------------------------------------------ */

app.get('/api/dashboard', (req, res) => {
  const cfg = settings.lerTodas();
  const tz = time.fusoValido(cfg.timezone) ? cfg.timezone : 'America/Bahia';
  const agora = new Date();
  const partes = time.partesLocais(agora, tz);
  const inicioDia = time.localParaUtc(partes.ano, partes.mes, partes.dia, 0, 0, tz);
  const inicioDiaIso = inicioDia.toISOString();

  const totalAgendamentos = db.get('SELECT COUNT(*) AS total FROM schedules').total;
  const agendamentosAtivos = db.get('SELECT COUNT(*) AS total FROM schedules WHERE active = 1').total;
  const totalConexoes = db.get('SELECT COUNT(*) AS total FROM connections').total;
  const conexoesOk = db.get("SELECT COUNT(*) AS total FROM connections WHERE status = 'ok'").total;
  const enviadasHoje = db.get(
    "SELECT COUNT(*) AS total FROM runs WHERE status = 'enviada' AND sent_at >= ?",
    [inicioDiaIso]
  ).total;
  const errosHoje = db.get(
    "SELECT COUNT(*) AS total FROM runs WHERE status = 'erro' AND updated_at >= ?",
    [inicioDiaIso]
  ).total;
  const naFila = db.get(
    "SELECT COUNT(*) AS total FROM runs WHERE status IN ('pendente', 'enviando')"
  ).total;
  const emRetentativa = db.get(
    "SELECT COUNT(*) AS total FROM runs WHERE status = 'tentando_novamente'"
  ).total;
  const totalEnviadas = db.get("SELECT COUNT(*) AS total FROM runs WHERE status = 'enviada'").total;

  const proximos = scheduler.proximosEnvios(cfg, agora, 5);
  const ultimas = db
    .all(
      `SELECT id, schedule_name, connection_name, chat_id, message, status, scheduled_at, sent_at, error, attempts
         FROM runs ORDER BY id DESC LIMIT 8`
    )
    .map((r) => ({ ...r, message: String(r.message || '').slice(0, 160) }));

  res.json({
    ok: true,
    timezone: tz,
    agora: agora.toISOString(),
    agoraLocal: time.formatarNoFuso(agora, tz),
    automacaoAtiva: cfg.automation_enabled === '1',
    protecaoAtiva: auth.senhaConfigurada(),
    cronExternoConfigurado: Boolean(String(process.env.CRON_SECRET || '').trim()),
    agendadorInterno: agendadorInternoAtivo(),
    alertas: {
      habilitado: cfg.alert_on_failure === '1',
      conexaoId: Number(cfg.alert_connection_id) || null,
    },
    metricas: {
      totalAgendamentos,
      agendamentosAtivos,
      totalConexoes,
      conexoesOk,
      enviadasHoje,
      errosHoje,
      naFila,
      emRetentativa,
      totalEnviadas,
    },
    proximosEnvios: proximos,
    ultimasExecucoes: ultimas,
    worker: scheduler.estadoWorker(),
  });
});

/* ------------------------------------------------------------------ */
/* Conexões Telegram                                                  */
/* ------------------------------------------------------------------ */

app.get('/api/connections', (req, res) => {
  const linhas = db.all('SELECT * FROM connections ORDER BY id DESC');
  res.json({ ok: true, connections: linhas.map(conexaoPublica) });
});

app.post('/api/connections', async (req, res) => {
  const { nome, chatId, token, erros } = validarConexao(req.body || {}, { exigirToken: true });
  if (erros.length) return erro(res, 400, erros.join(' '));

  const agora = new Date().toISOString();
  const id = db.run(
    `INSERT INTO connections (name, token_enc, chat_id, status, created_at, updated_at)
     VALUES (?, ?, ?, 'nao_verificada', ?, ?)`,
    [nome, crypto.criptografar(token), chatId, agora, agora]
  );

  const verificacao = await verificarConexao(id);
  const linha = db.get('SELECT * FROM connections WHERE id = ?', [id]);
  res.status(201).json({
    ok: true,
    connection: conexaoPublica(linha),
    verificacao,
  });
});

app.put('/api/connections/:id', async (req, res) => {
  const id = Number(req.params.id);
  const atual = db.get('SELECT * FROM connections WHERE id = ?', [id]);
  if (!atual) return erro(res, 404, 'Conexão não encontrada.');

  const { nome, chatId, token, erros } = validarConexao(req.body || {}, { exigirToken: false });
  if (erros.length) return erro(res, 400, erros.join(' '));

  const tokenEnc = token ? crypto.criptografar(token) : atual.token_enc;
  const mudou = token || chatId !== atual.chat_id;
  db.run(
    `UPDATE connections
        SET name = ?, chat_id = ?, token_enc = ?, status = ?, last_error = ?, updated_at = ?
      WHERE id = ?`,
    [nome, chatId, tokenEnc, mudou ? 'nao_verificada' : atual.status, mudou ? null : atual.last_error, new Date().toISOString(), id]
  );

  let verificacao = null;
  if (mudou) verificacao = await verificarConexao(id);
  const linha = db.get('SELECT * FROM connections WHERE id = ?', [id]);
  res.json({ ok: true, connection: conexaoPublica(linha), verificacao });
});

app.delete('/api/connections/:id', (req, res) => {
  const id = Number(req.params.id);
  const atual = db.get('SELECT * FROM connections WHERE id = ?', [id]);
  if (!atual) return erro(res, 404, 'Conexão não encontrada.');

  db.run('DELETE FROM connections WHERE id = ?', [id]);
  for (const agendamento of db.all('SELECT id, connection_ids FROM schedules')) {
    let ids = [];
    try {
      ids = JSON.parse(agendamento.connection_ids);
    } catch {
      ids = [];
    }
    if (!ids.includes(id)) continue;
    const restantes = ids.filter((valor) => valor !== id);
    db.run('UPDATE schedules SET connection_ids = ?, active = ?, updated_at = ? WHERE id = ?', [
      JSON.stringify(restantes),
      restantes.length ? 1 : 0,
      new Date().toISOString(),
      agendamento.id,
    ]);
  }
  db.registrarLog('info', 'conexao.removida', `Conexão ${id} removida.`);
  res.json({ ok: true });
});

app.post('/api/connections/:id/test', async (req, res) => {
  const id = Number(req.params.id);
  const atual = db.get('SELECT id FROM connections WHERE id = ?', [id]);
  if (!atual) return erro(res, 404, 'Conexão não encontrada.');
  const verificacao = await verificarConexao(id);
  const linha = db.get('SELECT * FROM connections WHERE id = ?', [id]);
  const connection = conexaoPublica(linha);
  if (!verificacao.ok) {
    // Erro real da API oficial: o painel precisa mostrar o motivo, não "200 OK".
    return res.status(502).json({ ok: false, erro: verificacao.erro, verificacao, connection });
  }
  return res.json({ ok: true, verificacao, connection });
});

app.post('/api/connections/:id/send-test', async (req, res) => {
  const id = Number(req.params.id);
  const conexao = db.get('SELECT * FROM connections WHERE id = ?', [id]);
  if (!conexao) return erro(res, 404, 'Conexão não encontrada.');

  const mensagem = texto(
    req.body && req.body.message ? req.body.message : 'Teste de conexão: envio automático funcionando ✅',
    4000
  );
  const resultado = await enviarTeste(conexao, mensagem);
  if (!resultado.ok) {
    return res.status(502).json({
      ok: false,
      erro: resultado.erro,
      codigo: resultado.codigo || null,
      retryAfter: resultado.retryAfter || null,
      resposta: resultado.resposta,
    });
  }
  return res.json({
    ok: true,
    messageId: resultado.messageId,
    duracaoMs: resultado.duracaoMs,
    chat: conexao.chat_title || conexao.name,
    resposta: resultado.resposta,
  });
});

async function verificarConexao(id) {
  const conexao = db.get('SELECT * FROM connections WHERE id = ?', [id]);
  if (!conexao) return { ok: false, erro: 'Conexão não encontrada.' };
  let token;
  try {
    token = crypto.descriptografar(conexao.token_enc);
  } catch (err) {
    db.run('UPDATE connections SET status = ?, last_error = ?, last_check_at = ? WHERE id = ?', [
      'erro',
      `Token ilegível: ${err.message}`.slice(0, 500),
      new Date().toISOString(),
      id,
    ]);
    return { ok: false, erro: `Token ilegível: ${err.message}` };
  }

  // getMe e getChat em paralelo: corta pela metade a latência do "Testar conexão".
  const [bot, chat] = await Promise.all([
    telegram.obterInfoBot(token),
    telegram.obterChat(token, conexao.chat_id),
  ]);
  if (!bot.ok) {
    db.run('UPDATE connections SET status = ?, last_error = ?, last_check_at = ? WHERE id = ?', [
      'erro',
      String(bot.erro).slice(0, 500),
      new Date().toISOString(),
      id,
    ]);
    return { ok: false, erro: bot.erro, etapa: 'getMe' };
  }

  if (!chat.ok) {
    db.run(
      'UPDATE connections SET status = ?, bot_username = ?, last_error = ?, last_check_at = ? WHERE id = ?',
      ['erro', bot.username, String(chat.erro).slice(0, 500), new Date().toISOString(), id]
    );
    return {
      ok: false,
      erro: `Bot @${bot.username} válido, mas o chat não foi encontrado: ${chat.erro}. Verifique o ID e se o bot está no grupo.`,
      etapa: 'getChat',
      botUsername: bot.username,
    };
  }

  db.run(
    `UPDATE connections
        SET status = 'ok', bot_username = ?, chat_title = ?, last_error = NULL, last_check_at = ?
      WHERE id = ?`,
    [bot.username, chat.titulo, new Date().toISOString(), id]
  );
  db.registrarLog('info', 'conexao.verificada', `Conexão ${id} verificada com sucesso (@${bot.username}).`);
  return { ok: true, botUsername: bot.username, chatTitulo: chat.titulo, chatTipo: chat.tipo };
}

async function enviarTeste(conexao, mensagem) {
  let token;
  try {
    token = crypto.descriptografar(conexao.token_enc);
  } catch (err) {
    return { ok: false, erro: `Token ilegível: ${err.message}` };
  }
  const resultado = await telegram.enviarMensagem(token, conexao.chat_id, mensagem, true);
  const agora = new Date().toISOString();
  const tzConfigurada = settings.obter('timezone');
  const partes = time.partesLocais(
    new Date(),
    time.fusoValido(tzConfigurada) ? tzConfigurada : 'America/Bahia'
  );
  db.run(
    `INSERT INTO runs (
       schedule_id, schedule_name, connection_id, connection_name, chat_id, message, bold,
       run_date, scheduled_time, scheduled_at, status, source, attempts, sent_at, error,
       api_response, telegram_message_id, created_at, updated_at
     ) VALUES (NULL, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, 'teste', 1, ?, ?, ?, ?, ?, ?)`,
    [
      'Envio de teste',
      conexao.id,
      conexao.name,
      conexao.chat_id,
      mensagem,
      partes.chaveData,
      `${String(partes.hora).padStart(2, '0')}:${String(partes.minuto).padStart(2, '0')}`,
      agora,
      resultado.ok ? 'enviada' : 'erro',
      resultado.ok ? agora : null,
      resultado.ok ? null : String(resultado.erro || '').slice(0, 1000),
      JSON.stringify(resultado.resposta || {}).slice(0, 2000),
      resultado.messageId ? String(resultado.messageId) : null,
      agora,
      agora,
    ]
  );
  if (resultado.ok) {
    db.run("UPDATE connections SET status = 'ok', last_check_at = ?, last_error = NULL WHERE id = ?", [
      agora,
      conexao.id,
    ]);
  }
  return resultado;
}

/* ------------------------------------------------------------------ */
/* Agendamentos                                                       */
/* ------------------------------------------------------------------ */

function agendamentoPublico(linha, cfg) {
  const ids = (() => {
    try {
      return JSON.parse(linha.connection_ids);
    } catch {
      return [];
    }
  })();
  const conexoes = ids
    .map((id) => db.get('SELECT id, name, chat_id, chat_title, status FROM connections WHERE id = ?', [id]))
    .filter(Boolean);
  const dias = (() => {
    try {
      return JSON.parse(linha.days);
    } catch {
      return [0, 1, 2, 3, 4, 5, 6];
    }
  })();
  const tz = linha.timezone && time.fusoValido(linha.timezone) ? linha.timezone : cfg.timezone;
  const [hora, minuto] = String(linha.time_hhmm).split(':').map(Number);
  const proxima = time.proximaOcorrencia({ hora, minuto, dias, tz }, new Date());
  return {
    id: linha.id,
    name: linha.name,
    message: linha.message,
    time: linha.time_hhmm,
    connection_ids: ids,
    conexoes,
    days: dias,
    bold: Boolean(linha.bold),
    active: Boolean(linha.active),
    timezone: linha.timezone,
    timezoneEfetivo: tz,
    proximoEnvio: proxima ? proxima.toISOString() : null,
    proximoEnvioLocal: proxima ? time.formatarNoFuso(proxima, tz) : null,
    created_at: linha.created_at,
    updated_at: linha.updated_at,
  };
}

app.get('/api/schedules', (req, res) => {
  const cfg = settings.lerTodas();
  const linhas = db.all('SELECT * FROM schedules ORDER BY time_hhmm ASC, id ASC');
  res.json({ ok: true, schedules: linhas.map((linha) => agendamentoPublico(linha, cfg)) });
});

app.post('/api/schedules', (req, res) => {
  const { dados, erros } = validarAgendamento(req.body || {});
  if (erros.length) return erro(res, 400, erros.join(' '));
  const agora = new Date().toISOString();
  const id = db.run(
    `INSERT INTO schedules (name, message, time_hhmm, connection_ids, days, bold, active, timezone, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      dados.name,
      dados.message,
      dados.time_hhmm,
      JSON.stringify(dados.connection_ids),
      JSON.stringify(dados.days),
      dados.bold,
      dados.active,
      dados.timezone,
      agora,
      agora,
    ]
  );
  db.registrarLog('info', 'agendamento.criado', `Agendamento ${id} criado para ${dados.time_hhmm}.`);
  const linha = db.get('SELECT * FROM schedules WHERE id = ?', [id]);
  res.status(201).json({ ok: true, schedule: agendamentoPublico(linha, settings.lerTodas()) });
});

app.put('/api/schedules/:id', (req, res) => {
  const id = Number(req.params.id);
  const atual = db.get('SELECT * FROM schedules WHERE id = ?', [id]);
  if (!atual) return erro(res, 404, 'Agendamento não encontrado.');

  const { dados, erros } = validarAgendamento(req.body || {}, { parcial: true });
  if (erros.length) return erro(res, 400, erros.join(' '));

  const campos = {
    name: dados.name !== undefined ? dados.name : atual.name,
    message: dados.message !== undefined ? dados.message : atual.message,
    time_hhmm: dados.time_hhmm !== undefined ? dados.time_hhmm : atual.time_hhmm,
    connection_ids:
      dados.connection_ids !== undefined ? JSON.stringify(dados.connection_ids) : atual.connection_ids,
    days: dados.days !== undefined ? JSON.stringify(dados.days) : atual.days,
    bold: dados.bold !== undefined ? dados.bold : atual.bold,
    active: dados.active !== undefined ? dados.active : atual.active,
    timezone: dados.timezone !== undefined ? dados.timezone : atual.timezone,
  };

  db.run(
    `UPDATE schedules
        SET name = ?, message = ?, time_hhmm = ?, connection_ids = ?, days = ?, bold = ?, active = ?, timezone = ?, updated_at = ?
      WHERE id = ?`,
    [
      campos.name,
      campos.message,
      campos.time_hhmm,
      campos.connection_ids,
      campos.days,
      campos.bold,
      campos.active,
      campos.timezone,
      new Date().toISOString(),
      id,
    ]
  );
  db.registrarLog('info', 'agendamento.atualizado', `Agendamento ${id} atualizado.`);
  const linha = db.get('SELECT * FROM schedules WHERE id = ?', [id]);
  res.json({ ok: true, schedule: agendamentoPublico(linha, settings.lerTodas()) });
});

app.post('/api/schedules/:id/toggle', (req, res) => {
  const id = Number(req.params.id);
  const atual = db.get('SELECT * FROM schedules WHERE id = ?', [id]);
  if (!atual) return erro(res, 404, 'Agendamento não encontrado.');
  const ativar = req.body && req.body.active !== undefined ? Boolean(req.body.active) : !atual.active;
  db.run('UPDATE schedules SET active = ?, updated_at = ? WHERE id = ?', [ativar ? 1 : 0, new Date().toISOString(), id]);
  const linha = db.get('SELECT * FROM schedules WHERE id = ?', [id]);
  res.json({ ok: true, schedule: agendamentoPublico(linha, settings.lerTodas()) });
});

app.delete('/api/schedules/:id', (req, res) => {
  const id = Number(req.params.id);
  const atual = db.get('SELECT id FROM schedules WHERE id = ?', [id]);
  if (!atual) return erro(res, 404, 'Agendamento não encontrado.');
  db.run('DELETE FROM schedules WHERE id = ?', [id]);
  db.registrarLog('info', 'agendamento.removido', `Agendamento ${id} removido.`);
  res.json({ ok: true });
});

app.post('/api/schedules/:id/enviar-agora', async (req, res) => {
  const id = Number(req.params.id);
  const agendamento = db.get('SELECT * FROM schedules WHERE id = ?', [id]);
  if (!agendamento) return erro(res, 404, 'Agendamento não encontrado.');

  const ids = (() => {
    try {
      return JSON.parse(agendamento.connection_ids);
    } catch {
      return [];
    }
  })();
  // Envia para todas as conexões do agendamento ao mesmo tempo (antes era uma
  // por vez: 10 grupos com problema de rede levavam minutos).
  const resultados = (
    await Promise.all(
      ids.map(async (conexaoId) => {
        const conexao = db.get('SELECT * FROM connections WHERE id = ?', [conexaoId]);
        if (!conexao) return null;
        const resultado = await enviarTeste(conexao, agendamento.message);
        return {
          conexao: conexao.name,
          ok: resultado.ok,
          erro: resultado.erro || null,
          messageId: resultado.messageId || null,
          duracaoMs: resultado.duracaoMs,
        };
      })
    )
  ).filter(Boolean);
  if (!resultados.length) return erro(res, 400, 'Este agendamento não possui conexões válidas.');
  const todosOk = resultados.every((r) => r.ok);
  return res
    .status(todosOk ? 200 : 502)
    .json({ ok: todosOk, resultados, erro: todosOk ? null : resultados.find((r) => !r.ok).erro });
});

/* ------------------------------------------------------------------ */
/* Histórico                                                          */
/* ------------------------------------------------------------------ */

app.get('/api/history', (req, res) => {
  const limite = Math.min(Math.max(Number(req.query.limit) || 50, 1), 200);
  const pagina = Math.max(Number(req.query.page) || 1, 1);
  const deslocamento = (pagina - 1) * limite;
  const filtros = [];
  const params = [];

  const statusPermitidos = ['pendente', 'enviando', 'tentando_novamente', 'enviada', 'erro'];
  if (req.query.status && statusPermitidos.includes(String(req.query.status))) {
    filtros.push('status = ?');
    params.push(String(req.query.status));
  }
  if (req.query.scheduleId) {
    filtros.push('schedule_id = ?');
    params.push(Number(req.query.scheduleId));
  }
  if (req.query.connectionId) {
    filtros.push('connection_id = ?');
    params.push(Number(req.query.connectionId));
  }
  const onde = filtros.length ? `WHERE ${filtros.join(' AND ')}` : '';
  const total = db.get(`SELECT COUNT(*) AS total FROM runs ${onde}`, params).total;
  const linhas = db.all(`SELECT * FROM runs ${onde} ORDER BY id DESC LIMIT ? OFFSET ?`, [...params, limite, deslocamento]);

  const cfg = settings.lerTodas();
  const tz = time.fusoValido(cfg.timezone) ? cfg.timezone : 'America/Bahia';
  res.json({
    ok: true,
    total,
    page: pagina,
    limit: limite,
    timezone: tz,
    runs: linhas.map((linha) => ({
      ...linha,
      enviadoEmLocal: linha.sent_at ? time.formatarNoFuso(new Date(linha.sent_at), tz) : null,
      agendadoParaLocal: linha.scheduled_at ? time.formatarNoFuso(new Date(linha.scheduled_at), tz) : null,
      proximaTentativaLocal: linha.next_attempt_at
        ? time.formatarNoFuso(new Date(linha.next_attempt_at), tz)
        : null,
    })),
  });
});

app.post('/api/history/:id/retry', async (req, res) => {
  const id = Number(req.params.id);
  const execucao = db.get('SELECT * FROM runs WHERE id = ?', [id]);
  if (!execucao) return erro(res, 404, 'Registro não encontrado.');
  if (execucao.status !== 'erro') return erro(res, 400, 'Somente envios com erro podem ser reprocessados.');
  db.run(
    "UPDATE runs SET status = 'pendente', attempts = 0, error = NULL, next_attempt_at = ?, updated_at = ? WHERE id = ?",
    [new Date().toISOString(), new Date().toISOString(), id]
  );
  await scheduler.tick();
  const atualizado = db.get('SELECT * FROM runs WHERE id = ?', [id]);
  res.json({ ok: true, run: atualizado });
});

/* ------------------------------------------------------------------ */
/* Configurações e backup                                             */
/* ------------------------------------------------------------------ */

app.get('/api/settings', (req, res) => {
  res.json({
    ok: true,
    settings: settings.lerTodas(),
    protecaoAtiva: auth.senhaConfigurada(),
    cronExternoConfigurado: Boolean(String(process.env.CRON_SECRET || '').trim()),
    timezonesComuns: [
      'America/Bahia',
      'America/Sao_Paulo',
      'America/Fortaleza',
      'America/Recife',
      'America/Belem',
      'America/Manaus',
      'America/Cuiaba',
      'America/Campo_Grande',
      'America/Porto_Velho',
      'America/Rio_Branco',
      'America/Noronha',
      'America/New_York',
      'Europe/Lisbon',
      'UTC',
    ],
  });
});

app.put('/api/settings', (req, res) => {
  const resultado = settings.atualizar((req.body && req.body.settings) || req.body || {});
  if (!resultado.ok) return erro(res, 400, resultado.erros.join(' '));
  db.registrarLog('info', 'configuracoes.atualizadas', 'Configurações gerais atualizadas.');
  res.json({ ok: true, settings: resultado.settings });
});

app.get('/api/backup', (req, res) => {
  const incluirSegredos = String(req.query.secrets || '') === '1';
  const conexoes = db.all('SELECT * FROM connections').map((linha) => ({
    name: linha.name,
    chat_id: linha.chat_id,
    bot_username: linha.bot_username,
    chat_title: linha.chat_title,
    token: incluirSegredos
      ? (() => {
          try {
            return crypto.descriptografar(linha.token_enc);
          } catch {
            return null;
          }
        })()
      : null,
  }));
  const agendamentos = db.all('SELECT * FROM schedules').map((linha) => ({
    name: linha.name,
    message: linha.message,
    time: linha.time_hhmm,
    connection_ids: JSON.parse(linha.connection_ids || '[]'),
    days: JSON.parse(linha.days || '[0,1,2,3,4,5,6]'),
    bold: Boolean(linha.bold),
    active: Boolean(linha.active),
    timezone: linha.timezone,
  }));
  res.setHeader('content-disposition', 'attachment; filename="backup-automacao-telegram.json"');
  res.json({
    ok: true,
    exportadoEm: new Date().toISOString(),
    incluiTokens: incluirSegredos,
    settings: settings.lerTodas(),
    connections: conexoes,
    schedules: agendamentos,
  });
});

app.post('/api/backup/restore', async (req, res) => {
  const dados = req.body || {};
  let conexoesCriadas = 0;
  let agendamentosCriados = 0;
  const mapaConexoes = {};

  for (const conexao of Array.isArray(dados.connections) ? dados.connections : []) {
    const nome = texto(conexao.name, 120);
    const chatId = texto(conexao.chat_id, 60);
    if (!nome || !REGRA_CHAT.test(chatId)) continue;
    const existente = db.get('SELECT id FROM connections WHERE name = ? AND chat_id = ?', [nome, chatId]);
    if (existente) {
      mapaConexoes[nome] = existente.id;
      continue;
    }
    if (!crypto.tokenValido(conexao.token)) continue;
    const agora = new Date().toISOString();
    const id = db.run(
      `INSERT INTO connections (name, token_enc, chat_id, bot_username, chat_title, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'nao_verificada', ?, ?)`,
      [nome, crypto.criptografar(conexao.token), chatId, conexao.bot_username || null, conexao.chat_title || null, agora, agora]
    );
    mapaConexoes[nome] = id;
    conexoesCriadas += 1;
  }

  for (const agendamento of Array.isArray(dados.schedules) ? dados.schedules : []) {
    const nome = texto(agendamento.name, 120);
    const mensagem = String(agendamento.message || '').trim();
    const horario = texto(agendamento.time, 5);
    if (!nome || !mensagem || !REGRA_HORARIO.test(horario)) continue;
    const ids = (Array.isArray(agendamento.connection_ids) ? agendamento.connection_ids : [])
      .map((valor) => {
        if (typeof valor === 'string') return mapaConexoes[valor] || Number(valor) || 0;
        return mapaConexoes[valor] || Number(valor) || 0;
      })
      .filter((id) => id && db.get('SELECT id FROM connections WHERE id = ?', [id]));
    if (!ids.length) continue;
    const existente = db.get('SELECT id FROM schedules WHERE name = ? AND time_hhmm = ?', [nome, horario]);
    if (existente) continue;
    const agora = new Date().toISOString();
    db.run(
      `INSERT INTO schedules (name, message, time_hhmm, connection_ids, days, bold, active, timezone, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        nome,
        mensagem,
        horario,
        JSON.stringify(ids),
        JSON.stringify(normalizarDias(agendamento.days)),
        agendamento.bold === false ? 0 : 1,
        agendamento.active === false ? 0 : 1,
        agendamento.timezone || null,
        agora,
        agora,
      ]
    );
    agendamentosCriados += 1;
  }

  if (dados.settings && typeof dados.settings === 'object') settings.atualizar(dados.settings);
  db.registrarLog('info', 'backup.restaurado', `${conexoesCriadas} conexões e ${agendamentosCriados} agendamentos restaurados.`);
  res.json({ ok: true, conexoesCriadas, agendamentosCriados });
});

/* ------------------------------------------------------------------ */
/* Arquivos estáticos do painel                                       */
/* ------------------------------------------------------------------ */

const DIST = path.join(__dirname, '..', 'client', 'dist');
if (fs.existsSync(DIST)) {
  app.use(express.static(DIST, { index: false, maxAge: '1h' }));
}
app.get('*', (req, res, next) => {
  if (req.path.startsWith('/api/')) return next();
  const indexHtml = path.join(DIST, 'index.html');
  if (fs.existsSync(indexHtml)) return res.sendFile(indexHtml);
  return res
    .status(503)
    .type('html')
    .send('<h1>Painel não compilado</h1><p>Execute <code>npm run build</code> para gerar o painel.</p>');
});

app.use((req, res) => erro(res, 404, 'Rota não encontrada.'));
app.use((err, req, res, next) => {
  console.error('[api]', err && err.message);
  if (res.headersSent) return next(err);
  return erro(res, 500, 'Erro interno no servidor.');
});

/* ------------------------------------------------------------------ */
/* Inicialização                                                      */
/* ------------------------------------------------------------------ */

async function iniciar() {
  // Rede de segurança: nenhuma falha isolada pode derrubar o agendador.
  process.on('unhandledRejection', (motivo) => {
    console.error('[automacao-telegram] rejeição não tratada:', (motivo && motivo.stack) || motivo);
  });
  process.on('uncaughtException', (err) => {
    console.error('[automacao-telegram] exceção não tratada:', (err && err.stack) || err);
  });

  await db.init();
  // Restaura conexões/agendamentos de fora do contêiner ANTES de atender.
  const persistencia = await durable.iniciar();
  if (persistencia.modo === 'local-efemera') {
    console.warn(
      '[automacao-telegram] persistência apenas local: conexões podem ser perdidas em uma nova publicação. Configure SUPABASE_URL e SUPABASE_SERVICE_ROLE_KEY.'
    );
  }
  if (agendadorInternoAtivo()) {
    scheduler.iniciar();
  } else {
    console.log(
      '[automacao-telegram] agendador interno desativado (DISABLE_INTERNAL_SCHEDULER=1): os envios são feitos pelo worker externo ou pelo cron.'
    );
  }
  const servidor = app.listen(PORTA, '0.0.0.0', () => {
    console.log(`[automacao-telegram] painel e API em http://0.0.0.0:${PORTA}`);
    console.log(`[automacao-telegram] fuso padrão: ${settings.obter('timezone')}`);
    if (!auth.senhaConfigurada()) {
      console.warn('[automacao-telegram] APP_PASSWORD não definido: painel sem senha. Configure para proteger o acesso.');
    }
    if (!String(process.env.CRON_SECRET || '').trim()) {
      console.warn('[automacao-telegram] CRON_SECRET não definido: endpoint de cron externo desativado.');
    }
  });
  const encerrar = () => {
    scheduler.parar();
    // Envia o último estado antes de sair, para não perder a última alteração.
    Promise.resolve(durable.encerrar())
      .catch(() => {})
      .finally(() => {
        db.fechar();
        servidor.close(() => process.exit(0));
        setTimeout(() => process.exit(0), 3000).unref();
      });
  };
  process.on('SIGTERM', encerrar);
  process.on('SIGINT', encerrar);
  return servidor;
}

if (require.main === module) {
  iniciar().catch((err) => {
    console.error('[automacao-telegram] falha ao iniciar', err);
    process.exit(1);
  });
}

module.exports = { app, iniciar };
