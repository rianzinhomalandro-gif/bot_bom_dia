'use strict';

/**
 * Teste de integração do envio de mensagens.
 *
 * Sobe o servidor real (server/index.js) em processo separado e um servidor
 * falso que imita a API oficial do Telegram. Verifica o caminho completo que o
 * usuário percorre: cadastrar conexão, botão de mensagem de teste, negrito,
 * várias conexões/grupos, erro real da API, agendamento automático pontual e
 * ausência de envio duplicado.
 *
 * O servidor falso responde exatamente como a API oficial (ok/result/
 * error_code/description), então qualquer erro de parâmetro ou de leitura da
 * resposta aparece aqui antes de chegar ao Telegram de verdade.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const net = require('node:net');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const TOKEN_A = '111111111:AAHtokenDoBotAdiario1234567890';
const TOKEN_B = '222222222:AAHtokenDoBotBdiario1234567890';
const TOKEN_INVALIDO = '999999999:AAHtokenInvalido1234567890';
const CHAT_A = '-1001111111111';
const CHAT_B = '-1002222222222';
const CHAT_INEXISTENTE = '-999999';
const CRON_SECRET = 'segredo-de-teste';
const MENSAGEM = 'Bom dia Família que hoje seja mais um dia abençoado ✅️';

const recebidos = [];
let proximoMessageId = 500;

function responderJson(res, status, corpo) {
  const texto = JSON.stringify(corpo);
  res.writeHead(status, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(texto),
  });
  res.end(texto);
}

/** Imita a API oficial: mesmos campos, mesmos códigos de erro. */
function criarTelegramFalso() {
  const servidor = http.createServer((req, res) => {
    const partes = req.url.split('?')[0].split('/').filter(Boolean);
    const token = (partes[0] || '').replace(/^bot/, '');
    const metodo = partes[1] || '';
    let bruto = '';
    req.on('data', (pedaco) => {
      bruto += pedaco;
    });
    req.on('end', () => {
      const corpo = bruto ? JSON.parse(bruto) : {};
      if (token === TOKEN_INVALIDO) {
        return responderJson(res, 401, { ok: false, error_code: 401, description: 'Unauthorized' });
      }
      if (metodo === 'getMe') {
        return responderJson(res, 200, {
          ok: true,
          result: { id: 1, is_bot: true, first_name: 'Bot', username: `bot_${token.slice(0, 4)}` },
        });
      }
      if (metodo === 'getChat') {
        if (String(corpo.chat_id) === CHAT_INEXISTENTE) {
          return responderJson(res, 400, {
            ok: false,
            error_code: 400,
            description: 'Bad Request: chat not found',
          });
        }
        return responderJson(res, 200, {
          ok: true,
          result: { id: Number(corpo.chat_id), type: 'group', title: `Grupo ${corpo.chat_id}` },
        });
      }
      if (metodo === 'sendMessage') {
        if (String(corpo.chat_id) === CHAT_INEXISTENTE) {
          return responderJson(res, 400, {
            ok: false,
            error_code: 400,
            description: 'Bad Request: chat not found',
          });
        }
        recebidos.push({ token, ...corpo });
        proximoMessageId += 1;
        return responderJson(res, 200, {
          ok: true,
          result: {
            message_id: proximoMessageId,
            date: Math.floor(Date.now() / 1000),
            chat: { id: Number(corpo.chat_id) },
            text: corpo.text,
          },
        });
      }
      return responderJson(res, 404, { ok: false, error_code: 404, description: 'Not Found' });
    });
  });
  return new Promise((resolve) => {
    servidor.listen(0, () => resolve({ servidor, porta: servidor.address().port }));
  });
}

function portaDisponivel() {
  return new Promise((resolve) => {
    const sonda = net.createServer();
    sonda.listen(0, () => {
      const { port } = sonda.address();
      sonda.close(() => resolve(port));
    });
  });
}

async function esperarSaude(porta, limiteMs = 25000) {
  const inicio = Date.now();
  while (Date.now() - inicio < limiteMs) {
    try {
      const resposta = await fetch(`http://127.0.0.1:${porta}/api/health`);
      if (resposta.ok) return true;
    } catch {
      // servidor ainda subindo
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  return false;
}

async function chamar(porta, metodo, caminho, corpo) {
  const resposta = await fetch(`http://127.0.0.1:${porta}/api${caminho}`, {
    method: metodo,
    headers: { 'content-type': 'application/json', 'x-cron-key': CRON_SECRET },
    body: corpo === undefined ? undefined : JSON.stringify(corpo),
  });
  let json = null;
  try {
    json = await resposta.json();
  } catch {
    json = null;
  }
  return { status: resposta.status, json, texto: JSON.stringify(json) };
}

/** Hora atual e dia da semana no fuso configurado (padrão America/Bahia). */
function agoraNoFuso(tz = 'America/Bahia') {
  const formato = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    hourCycle: 'h23',
    hour: '2-digit',
    minute: '2-digit',
    weekday: 'short',
  });
  const partes = Object.fromEntries(formato.formatToParts(new Date()).map((p) => [p.type, p.value]));
  const mapa = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
  return { hora: `${partes.hour}:${partes.minute}`, dia: mapa[partes.weekday] };
}

test('envio de mensagens: teste manual, negrito, erro real, agendamento e anti-duplicidade', async (t) => {
  const { servidor: telegramFalso, porta: portaTelegram } = await criarTelegramFalso();
  const porta = await portaDisponivel();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'automacao-envio-'));

  const app = spawn(process.execPath, [path.join(__dirname, '..', 'server', 'index.js')], {
    env: {
      ...process.env,
      PORT: String(porta),
      DATA_DIR: dataDir,
      TELEGRAM_API_BASE: `http://127.0.0.1:${portaTelegram}`,
      CRON_SECRET,
      APP_PASSWORD: '',
      TELEGRAM_TIMEOUT_MS: '8000',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let saida = '';
  app.stdout.on('data', (d) => {
    saida += d.toString();
  });
  app.stderr.on('data', (d) => {
    saida += d.toString();
  });

  t.after(async () => {
    app.kill('SIGKILL');
    await new Promise((r) => telegramFalso.close(r));
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  const subiu = await esperarSaude(porta);
  assert.equal(subiu, true, `servidor não respondeu em /api/health. Saída: ${saida.slice(-800)}`);

  // 1) Duas conexões distintas (bots e grupos diferentes)
  const conexaoA = await chamar(porta, 'POST', '/connections', {
    nome: 'Grupo VIP',
    chatId: CHAT_A,
    token: TOKEN_A,
  });
  assert.equal(conexaoA.status, 201, `cadastro da conexão A: ${conexaoA.texto}`);
  assert.equal(conexaoA.json.verificacao.ok, true, `verificação da conexão A: ${conexaoA.texto}`);

  const conexaoB = await chamar(porta, 'POST', '/connections', {
    nome: 'Grupo Oração',
    chatId: CHAT_B,
    token: TOKEN_B,
  });
  assert.equal(conexaoB.status, 201, `cadastro da conexão B: ${conexaoB.texto}`);
  const idA = conexaoA.json.connection.id;
  const idB = conexaoB.json.connection.id;

  // 2) Botão "Enviar teste" na conexão A — resposta imediata e mensagem em negrito
  const inicioA = Date.now();
  const testeA = await chamar(porta, 'POST', `/connections/${idA}/send-test`, { message: MENSAGEM });
  const duracaoA = Date.now() - inicioA;
  assert.equal(testeA.status, 200, `envio de teste A: ${testeA.texto}`);
  assert.equal(testeA.json.ok, true, `envio de teste A: ${testeA.texto}`);
  assert.equal(typeof testeA.json.messageId, 'number', `messageId real esperado: ${testeA.texto}`);
  assert.ok(duracaoA < 5000, `envio de teste demorou ${duracaoA}ms (esperado < 5000ms)`);

  const enviadaA = recebidos.at(-1);
  assert.equal(enviadaA.chat_id, CHAT_A, 'chat_id enviado à API oficial');
  assert.equal(enviadaA.parse_mode, 'HTML', 'parse_mode HTML é obrigatório para negrito');
  assert.equal(enviadaA.text, `<b>${MENSAGEM}</b>`, 'texto deve ir em negrito, com emoji preservado');

  // 3) Botão "Enviar teste" na conexão B — outro bot, outro grupo
  const testeB = await chamar(porta, 'POST', `/connections/${idB}/send-test`, { message: MENSAGEM });
  assert.equal(testeB.status, 200, `envio de teste B: ${testeB.texto}`);
  const enviadaB = recebidos.at(-1);
  assert.equal(enviadaB.chat_id, CHAT_B, 'chat_id do segundo grupo');
  assert.equal(enviadaB.token, TOKEN_B, 'token do bot da conexão B');
  assert.equal(enviadaB.text, `<b>${MENSAGEM}</b>`);

  // 4) Erro real: grupo inexistente deve devolver a mensagem da API, não 200
  const conexaoC = await chamar(porta, 'POST', '/connections', {
    nome: 'Grupo errado',
    chatId: CHAT_INEXISTENTE,
    token: TOKEN_A,
  });
  assert.ok([200, 201].includes(conexaoC.status), `cadastro C: ${conexaoC.texto}`);
  const idC = conexaoC.json.connection.id;

  const testeC = await chamar(porta, 'POST', `/connections/${idC}/send-test`, { message: MENSAGEM });
  assert.equal(testeC.status, 502, `erro de chat inexistente deve ser 502: ${testeC.texto}`);
  assert.match(String(testeC.json.erro), /chat not found|não encontrado/i, `erro real esperado: ${testeC.texto}`);

  const verificacaoC = await chamar(porta, 'POST', `/connections/${idC}/test`);
  assert.equal(verificacaoC.status, 502, `teste de conexão inválida deve ser 502: ${verificacaoC.texto}`);
  assert.match(String(verificacaoC.json.erro), /chat not found|não encontrado/i);

  // 5) Erro real: token inválido
  const conexaoD = await chamar(porta, 'POST', '/connections', {
    nome: 'Token inválido',
    chatId: CHAT_A,
    token: TOKEN_INVALIDO,
  });
  const idD = conexaoD.json.connection.id;
  const testeD = await chamar(porta, 'POST', `/connections/${idD}/test`);
  assert.equal(testeD.status, 502, `token inválido deve ser 502: ${testeD.texto}`);
  assert.match(String(testeD.json.erro), /unauthorized|token/i);

  // 6) Agendamento automático pontual: horário de agora, sem navegador aberto
  const { hora, dia } = agoraNoFuso();
  const criado = await chamar(porta, 'POST', '/schedules', {
    name: 'Bom dia família',
    message: MENSAGEM,
    time: hora,
    connection_ids: [idA, idB],
    days: [dia],
    bold: true,
    active: true,
    timezone: 'America/Bahia',
  });
  assert.ok([200, 201].includes(criado.status), `criação do agendamento: ${criado.texto}`);
  const idAgendamento = criado.json.schedule.id;

  const antesDoTick = recebidos.length;
  const tick = await chamar(porta, 'POST', '/cron/tick', {});
  assert.equal(tick.status, 200, `tick: ${tick.texto}`);
  assert.ok(tick.json.resumo.enviados >= 2, `o tick deveria enviar para as 2 conexões: ${tick.texto}`);

  const novas = recebidos.slice(antesDoTick);
  assert.equal(novas.length, 2, `duas mensagens (uma por grupo), recebidas: ${novas.length}`);
  for (const mensagem of novas) {
    assert.equal(mensagem.parse_mode, 'HTML');
    assert.equal(mensagem.text, `<b>${MENSAGEM}</b>`);
  }
  assert.deepEqual(
    novas.map((m) => m.chat_id).sort(),
    [CHAT_A, CHAT_B].sort(),
    'cada grupo recebeu a mensagem do seu bot'
  );

  // 7) Histórico registra sucesso com data/hora e id da mensagem
  const historico = await chamar(porta, 'GET', `/history?scheduleId=${idAgendamento}`);
  assert.equal(historico.status, 200, `histórico: ${historico.texto}`);
  assert.equal(historico.json.runs.length, 2, `duas execuções no histórico: ${historico.texto}`);
  for (const execucao of historico.json.runs) {
    assert.equal(execucao.status, 'enviada');
    assert.ok(execucao.sent_at, 'hora do envio registrada');
    assert.ok(execucao.telegram_message_id, 'message_id do Telegram registrado');
    assert.ok(execucao.enviadoEmLocal, 'hora local calculada no fuso');
  }

  // 8) Anti-duplicidade: novo tick no mesmo minuto não reenvia
  const tickRepetido = await chamar(porta, 'POST', '/cron/tick', {});
  assert.equal(tickRepetido.status, 200, `tick repetido: ${tickRepetido.texto}`);
  assert.equal(tickRepetido.json.resumo.enviados, 0, `não pode reenviar: ${tickRepetido.texto}`);
  assert.equal(recebidos.length, antesDoTick + 2, 'nenhuma mensagem duplicada foi enviada');

  // 9) Token nunca volta para o navegador
  const lista = await chamar(porta, 'GET', '/connections');
  assert.equal(lista.status, 200);
  assert.equal(lista.texto.includes(TOKEN_A), false, 'token não pode aparecer na API');
  assert.equal(lista.texto.includes(TOKEN_B), false, 'token não pode aparecer na API');
});
