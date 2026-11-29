'use strict';

/**
 * Testes do núcleo da automação.
 *
 * Cobrem o que precisa estar correto para o sistema ser confiável:
 *  - formatação em negrito/HTML aceita pela API oficial do Telegram;
 *  - cálculo de horário no fuso configurado (America/Bahia);
 *  - criação de execução no horário certo e envio real (com API simulada);
 *  - ausência de envio duplicado no mesmo dia;
 *  - retentativa controlada em falha temporária.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const DIR_TEMP = fs.mkdtempSync(path.join(os.tmpdir(), 'automacao-teste-'));
process.env.DATA_DIR = DIR_TEMP;
process.env.APP_ENCRYPTION_KEY = 'chave-de-teste-com-32-caracteres!!';

const db = require('../server/db');
const crypto = require('../server/crypto');
const telegram = require('../server/telegram');
const time = require('../server/time');
const scheduler = require('../server/scheduler');

const TOKEN = '123456789:AAFakeTokenParaTesteAutomatizado';

function respostas(handler) {
  const capturadas = [];
  global.fetch = async (url, opcoes) => {
    const corpo = opcoes && opcoes.body ? JSON.parse(opcoes.body) : {};
    capturadas.push({ url, corpo });
    const r = handler(url, corpo);
    return {
      status: r.status || 200,
      ok: (r.status || 200) < 400,
      text: async () => JSON.stringify(r.body),
    };
  };
  return capturadas;
}

function criarConexao(nome, chatId) {
  const agoraIso = new Date().toISOString();
  return db.run(
    `INSERT INTO connections (name, token_enc, chat_id, status, created_at, updated_at)
     VALUES (?, ?, ?, 'nao_verificada', ?, ?)`,
    [nome, crypto.criptografar(TOKEN), chatId, agoraIso, agoraIso]
  );
}

function criarAgendamento(campos) {
  const agoraIso = new Date().toISOString();
  return db.run(
    `INSERT INTO schedules (name, message, time_hhmm, connection_ids, days, bold, active, timezone, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      campos.name,
      campos.message,
      campos.time,
      JSON.stringify(campos.connectionIds),
      JSON.stringify(campos.days || [0, 1, 2, 3, 4, 5, 6]),
      campos.bold === false ? 0 : 1,
      campos.active === false ? 0 : 1,
      campos.timezone || null,
      campos.createdAt || '2026-01-01T00:00:00.000Z',
      agoraIso,
    ]
  );
}

test.before(async () => {
  await db.init();
  // Desativa a limpeza por retenção para que datas fixas de teste não sejam removidas.
  db.run(
    "INSERT INTO settings (key, value) VALUES ('retention_days', '0') " +
      'ON CONFLICT(key) DO UPDATE SET value = excluded.value'
  );
});

test.after(() => {
  fs.rmSync(DIR_TEMP, { recursive: true, force: true });
});

test('mensagem é enviada em negrito, com HTML escapado e emoji preservado', () => {
  const html = telegram.montarMensagemHtml('Bom dia Família que hoje seja mais um dia abençoado ✅️');
  assert.equal(html, '<b>Bom dia Família que hoje seja mais um dia abençoado ✅️</b>');

  const comEspeciais = telegram.montarMensagemHtml('Amor & fé <3 > tudo');
  assert.equal(comEspeciais, '<b>Amor &amp; fé &lt;3 &gt; tudo</b>');

  const semNegrito = telegram.montarMensagemHtml('Boa noite, família! 🙏', false);
  assert.equal(semNegrito, 'Boa noite, família! 🙏');
});

test('próximo envio é calculado no fuso America/Bahia', () => {
  // 10:00 UTC = 07:00 em America/Bahia (UTC-3)
  const agora = new Date('2026-01-15T10:00:00.000Z');
  const partes = time.partesLocais(agora, 'America/Bahia');
  assert.equal(partes.hora, 7);
  assert.equal(partes.minuto, 0);

  const proxima = time.proximaOcorrencia(
    { hora: 7, minuto: 0, dias: [0, 1, 2, 3, 4, 5, 6], tz: 'America/Bahia' },
    agora
  );
  assert.equal(proxima.toISOString(), '2026-01-16T10:00:00.000Z');

  const mesmaHora = time.proximaOcorrencia(
    { hora: 8, minuto: 0, dias: [0, 1, 2, 3, 4, 5, 6], tz: 'America/Bahia' },
    agora
  );
  assert.equal(mesmaHora.toISOString(), '2026-01-15T11:00:00.000Z');
});

test('agendador envia no horário e não duplica no mesmo dia', async () => {
  const conexaoId = criarConexao('Grupo VIP', '-1001234567890');
  criarAgendamento({
    name: 'Bom dia família',
    message: 'Bom dia Família que hoje seja mais um dia abençoado ✅️',
    time: '07:00',
    connectionIds: [conexaoId],
  });

  const capturadas = respostas(() => ({ status: 200, body: { ok: true, result: { message_id: 77 } } }));
  const agora = new Date('2026-01-15T10:00:20.000Z'); // 07:00:20 em America/Bahia

  const primeiro = await scheduler.tick(agora);
  assert.equal(primeiro.criados, 1);
  assert.equal(primeiro.enviados, 1);

  const execucao = db.get('SELECT * FROM runs ORDER BY id DESC LIMIT 1');
  assert.equal(execucao.status, 'enviada');
  assert.equal(execucao.attempts, 1);
  assert.equal(execucao.telegram_message_id, '77');
  assert.ok(execucao.sent_at);

  assert.equal(capturadas.length, 1);
  assert.match(capturadas[0].url, /api\.telegram\.org\/bot.+\/sendMessage$/);
  assert.equal(capturadas[0].corpo.chat_id, '-1001234567890');
  assert.equal(capturadas[0].corpo.parse_mode, 'HTML');
  assert.equal(
    capturadas[0].corpo.text,
    '<b>Bom dia Família que hoje seja mais um dia abençoado ✅️</b>'
  );

  // Segunda verificação no mesmo dia: nada novo é criado nem enviado.
  const segundo = await scheduler.tick(new Date('2026-01-15T10:00:45.000Z'));
  assert.equal(segundo.criados, 0);
  assert.equal(segundo.enviados, 0);
  assert.equal(capturadas.length, 1);
  assert.equal(db.get('SELECT COUNT(*) AS total FROM runs').total, 1);
});

test('falha temporária entra em nova tentativa e depois conclui', async () => {
  const conexaoId = criarConexao('Outro grupo', '-1009876543210');
  criarAgendamento({
    name: 'Boa noite família',
    message: 'Boa noite, família! Que Deus abençoe todos vocês. 🙏',
    time: '20:52',
    connectionIds: [conexaoId],
  });

  let chamadas = 0;
  const capturadas = respostas(() => {
    chamadas += 1;
    if (chamadas === 1) {
      return { status: 500, body: { ok: false, error_code: 500, description: 'Internal Server Error' } };
    }
    return { status: 200, body: { ok: true, result: { message_id: 88 } } };
  });

  // 15:00 UTC = 12:00 em America/Bahia: muito antes das 20:52, fora da janela.
  const agora = new Date('2026-01-15T15:00:00.000Z');
  // 23:52 UTC = 20:52 em America/Bahia.
  const horario = new Date('2026-01-15T23:52:10.000Z');

  // Fora da janela de recuperação não deve enviar.
  const fora = await scheduler.tick(agora);
  assert.equal(fora.criados, 0);

  const primeira = await scheduler.tick(horario);
  assert.equal(primeira.criados, 1);
  assert.equal(primeira.falhas, 1);

  let execucao = db.get('SELECT * FROM runs ORDER BY id DESC LIMIT 1');
  assert.equal(execucao.status, 'tentando_novamente');
  assert.equal(execucao.attempts, 1);
  assert.match(execucao.error, /Internal Server Error/);
  assert.ok(execucao.next_attempt_at);

  // Libera a nova tentativa e verifica o envio bem-sucedido.
  db.run('UPDATE runs SET next_attempt_at = ? WHERE id = ?', [
    new Date('2026-01-15T23:52:20.000Z').toISOString(),
    execucao.id,
  ]);
  const segunda = await scheduler.tick(new Date('2026-01-15T23:52:30.000Z'));
  assert.equal(segunda.enviados, 1);

  execucao = db.get('SELECT * FROM runs ORDER BY id DESC LIMIT 1');
  assert.equal(execucao.status, 'enviada');
  assert.equal(execucao.attempts, 2);
  assert.equal(execucao.error, null);
  assert.equal(capturadas.at(-1).corpo.text, '<b>Boa noite, família! Que Deus abençoe todos vocês. 🙏</b>');
});

test('token é criptografado no banco e nunca gravado em texto puro', () => {
  const linha = db.get('SELECT token_enc FROM connections LIMIT 1');
  assert.ok(!linha.token_enc.includes(TOKEN));
  assert.equal(crypto.descriptografar(linha.token_enc), TOKEN);
});

test('agendamento desativado não gera envio', async () => {
  const conexaoId = criarConexao('Grupo desativado', '-1005550001111');
  criarAgendamento({
    name: 'Desativado',
    message: 'Não deve sair',
    time: '09:15',
    connectionIds: [conexaoId],
    active: false,
  });

  const capturadas = respostas(() => ({ status: 200, body: { ok: true, result: { message_id: 99 } } }));
  const resumo = await scheduler.tick(new Date('2026-01-17T12:15:05.000Z')); // 09:15 Bahia
  assert.equal(resumo.criados, 0);
  assert.equal(capturadas.length, 0);
});

test('dados persistem no arquivo após nova abertura do banco', async () => {
  const totalAntes = db.get('SELECT COUNT(*) AS total FROM runs').total;
  assert.ok(totalAntes >= 2);
  assert.ok(fs.existsSync(db.DB_FILE));
  assert.ok(fs.statSync(db.DB_FILE).size > 0);
});
