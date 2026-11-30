'use strict';

/**
 * Testes de confiabilidade da automação 24/7.
 *
 * Diferente do teste de envio (que valida o botão "Enviar teste"), aqui o foco
 * é a operação diária:
 *   1. tick externo autenticado (cron) envia para vários grupos no horário e
 *      isola a falha de um grupo sem impedir os outros;
 *   2. nenhuma mensagem duplicada quando o tick roda de novo;
 *   3. o worker dedicado (server/worker.js) envia SEM servidor web nenhum,
 *      recupera uma execução travada por queda e não reenvia ao reiniciar;
 *   4. o banco continua íntegro com dois processos gravando no mesmo DATA_DIR.
 *
 * A API do Telegram é simulada por um servidor local que responde exatamente
 * como a oficial (ok/result/error_code/description).
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const RAIZ = path.join(__dirname, '..');
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'automacao-24h-'));
process.env.DATA_DIR = DATA_DIR;

const db = require('../server/db');
const crypto = require('../server/crypto');
const settings = require('../server/settings');
const time = require('../server/time');

const CHAT_VIP = '-1001111111111';
const CHAT_GRATIS = '-1002222222222';
const CHAT_QUEBRADO = '-1009999999999';
const MENSAGEM = 'Bom dia Família que hoje seja mais um dia abençoado ✅️';
const FUSO = 'America/Bahia';
const CRON_SECRET = 'segredo-de-teste-24h';

/* ------------------------------------------------------------------ */
/* Telegram falso (mesmo contrato da API oficial)                      */
/* ------------------------------------------------------------------ */

function criarTelegramFalso() {
  const recebidas = [];
  const servidor = http.createServer((req, res) => {
    let corpo = '';
    req.on('data', (pedaco) => {
      corpo += pedaco;
    });
    req.on('end', () => {
      const url = new URL(req.url, 'http://127.0.0.1');
      const metodo = url.pathname.split('/').filter(Boolean).pop();
      let dados = {};
      if (corpo) {
        const tipo = String(req.headers['content-type'] || '');
        if (tipo.includes('application/json')) {
          try {
            dados = JSON.parse(corpo);
          } catch {
            dados = {};
          }
        } else {
          dados = Object.fromEntries(new URLSearchParams(corpo));
        }
      }
      const responder = (status, objeto) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(objeto));
      };
      const chatId = dados.chat_id != null ? String(dados.chat_id) : '';

      if (metodo === 'getMe') {
        return responder(200, {
          ok: true,
          result: { id: 424242, is_bot: true, first_name: 'Bot', username: 'bot_teste' },
        });
      }
      if (metodo === 'getChat') {
        if (chatId === CHAT_QUEBRADO) {
          return responder(400, { ok: false, error_code: 400, description: 'Bad Request: chat not found' });
        }
        return responder(200, { ok: true, result: { id: Number(chatId), type: 'supergroup', title: `Chat ${chatId}` } });
      }
      if (metodo === 'sendMessage') {
        if (chatId === CHAT_QUEBRADO) {
          return responder(400, { ok: false, error_code: 400, description: 'Bad Request: chat not found' });
        }
        const registro = {
          chat_id: chatId,
          text: String(dados.text || ''),
          parse_mode: dados.parse_mode || null,
          em: Date.now(),
        };
        recebidas.push(registro);
        return responder(200, {
          ok: true,
          result: {
            message_id: recebidas.length,
            date: Math.floor(Date.now() / 1000),
            chat: { id: Number(chatId) },
            text: registro.text,
          },
        });
      }
      return responder(404, { ok: false, error_code: 404, description: 'Not Found' });
    });
  });
  return { servidor, recebidas };
}

/* ------------------------------------------------------------------ */
/* Utilidades                                                          */
/* ------------------------------------------------------------------ */

function escutar(servidor) {
  return new Promise((resolver) => {
    servidor.listen(0, '127.0.0.1', () => resolver(servidor.address().port));
  });
}

async function esperar(condicao, limiteMs = 25000, intervaloMs = 200) {
  const inicio = Date.now();
  while (Date.now() - inicio < limiteMs) {
    if (await condicao()) return true;
    await new Promise((r) => setTimeout(r, intervaloMs));
  }
  return false;
}

async function esperarSaude(porta, limiteMs = 20000) {
  return esperar(async () => {
    try {
      const resposta = await fetch(`http://127.0.0.1:${porta}/api/health`);
      return resposta.ok;
    } catch {
      return false;
    }
  }, limiteMs);
}

async function chamar(porta, metodo, caminho, opcoes = {}) {
  const resposta = await fetch(`http://127.0.0.1:${porta}${caminho}`, {
    method: metodo,
    headers: opcoes.headers || {},
    body: opcoes.corpo ? JSON.stringify(opcoes.corpo) : undefined,
  });
  let corpo = null;
  try {
    corpo = await resposta.json();
  } catch {
    corpo = null;
  }
  return { status: resposta.status, corpo };
}

function subirProcesso(script, env) {
  return spawn(process.execPath, [script], {
    cwd: RAIZ,
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function encerrarProcesso(processo, sinal = 'SIGTERM') {
  return new Promise((resolver) => {
    let saida = '';
    const capturar = (d) => {
      saida += d.toString();
    };
    if (processo.stdout) processo.stdout.on('data', capturar);
    if (processo.stderr) processo.stderr.on('data', capturar);

    // O processo pode já ter sido encerrado antes (encerramento duplicado no
    // t.after). Nesse caso o evento 'exit' não vem mais: resolve na hora.
    if (processo.exitCode !== null || processo.signalCode) {
      return resolver({ codigo: processo.exitCode, saida });
    }

    const limite = setTimeout(() => {
      processo.kill('SIGKILL');
    }, 10000);
    processo.once('exit', (codigo) => {
      clearTimeout(limite);
      resolver({ codigo, saida });
    });
    processo.kill(sinal);
  });
}

function criarConexao(nome, chatId, token) {
  const agora = new Date().toISOString();
  return db.run(
    `INSERT INTO connections (name, token_enc, chat_id, status, created_at, updated_at)
     VALUES (?, ?, ?, 'ok', ?, ?)`,
    [nome, crypto.criptografar(token), chatId, agora, agora]
  );
}

function criarAgendamento({ nome, mensagem, horario, conexoes, dias, ativo = 1 }) {
  const agora = new Date().toISOString();
  return db.run(
    `INSERT INTO schedules (name, message, time_hhmm, connection_ids, days, bold, active, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?)`,
    [nome, mensagem, horario, JSON.stringify(conexoes), JSON.stringify(dias), ativo, agora, agora]
  );
}

/** Horário local atual e o dia da semana, no fuso da automação. */
function agoraLocal() {
  return time.partesLocais(new Date(), FUSO);
}

/** Garante que ainda há tempo suficiente dentro do minuto para o teste. */
async function minutoEstavel() {
  const segundos = new Date().getSeconds();
  if (segundos >= 50) {
    await new Promise((r) => setTimeout(r, (61 - segundos) * 1000));
  }
  return agoraLocal();
}

/* ------------------------------------------------------------------ */
/* Testes                                                              */
/* ------------------------------------------------------------------ */

test('tick externo envia no horário para vários grupos, isola a falha e não duplica', async (t) => {
  await db.init();
  settings.definir('automation_enabled', '1');
  settings.definir('timezone', FUSO);
  settings.definir('alert_on_failure', '0');

  const fake = criarTelegramFalso();
  const portaFake = await escutar(fake.servidor);
  const portaApp = await new Promise((resolver) => {
    const sonda = http.createServer();
    sonda.listen(0, '127.0.0.1', () => {
      const porta = sonda.address().port;
      sonda.close(() => resolver(porta));
    });
  });

  const partes = await minutoEstavel();
  const horario = `${String(partes.hora).padStart(2, '0')}:${String(partes.minuto).padStart(2, '0')}`;

  const vip = criarConexao('GRUPO VIP', CHAT_VIP, '111111111:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA');
  const gratis = criarConexao('GRUPO GRÁTIS', CHAT_GRATIS, '222222222:BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB');
  const quebrado = criarConexao('GRUPO QUEBRADO', CHAT_QUEBRADO, '333333333:CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC');
  criarAgendamento({
    nome: 'Bom dia família',
    mensagem: MENSAGEM,
    horario,
    conexoes: [vip, gratis, quebrado],
    dias: [partes.diaSemana],
  });

  const app = subirProcesso('server/index.js', {
    PORT: String(portaApp),
    HOST: '127.0.0.1',
    DATA_DIR,
    TELEGRAM_API_BASE: `http://127.0.0.1:${portaFake}`,
    TELEGRAM_TIMEOUT_MS: '5000',
    CRON_SECRET,
    DISABLE_INTERNAL_SCHEDULER: '1',
    APP_PASSWORD: '',
  });
  t.after(async () => {
    await encerrarProcesso(app);
    fake.servidor.close();
  });

  assert.equal(await esperarSaude(portaApp), true, 'o servidor web deveria subir');

  const saude = await chamar(portaApp, 'GET', '/api/health');
  assert.equal(saude.status, 200);
  assert.equal(saude.corpo.agendadorInterno, false, 'com DISABLE_INTERNAL_SCHEDULER=1 o laço interno fica desligado');
  assert.equal(saude.corpo.timezone, FUSO);

  // Sem chave e com chave errada: o endpoint não executa nada.
  const semChave = await chamar(portaApp, 'POST', '/api/cron/tick');
  assert.equal(semChave.status, 401);
  const chaveErrada = await chamar(portaApp, 'POST', '/api/cron/tick', {
    headers: { 'x-cron-key': 'chave-errada' },
  });
  assert.equal(chaveErrada.status, 401);
  assert.equal(fake.recebidas.length, 0, 'nenhuma mensagem pode sair sem autenticação');

  // Tick externo autenticado (é o que um cron/VPS chama a cada minuto).
  const tick = await chamar(portaApp, 'POST', '/api/cron/tick', {
    headers: { 'x-cron-key': CRON_SECRET },
  });
  assert.equal(tick.status, 200, JSON.stringify(tick.corpo));
  assert.equal(tick.corpo.resumo.enviados, 2, 'os dois grupos válidos devem receber');
  assert.equal(tick.corpo.resumo.falhas, 1, 'o grupo com chat inválido deve falhar sozinho');

  // Negrito e formatação original preservados, um envio por grupo válido.
  assert.equal(fake.recebidas.length, 2);
  const destinos = fake.recebidas.map((m) => m.chat_id).sort();
  assert.deepEqual(destinos, [CHAT_GRATIS, CHAT_VIP].sort());
  for (const mensagem of fake.recebidas) {
    assert.equal(mensagem.parse_mode, 'HTML');
    assert.equal(mensagem.text, `<b>${MENSAGEM}</b>`);
  }

  // Histórico registra o message_id real e o erro do grupo quebrado.
  const enviadas = db.all("SELECT * FROM runs WHERE status = 'enviada' ORDER BY id");
  assert.equal(enviadas.length, 2);
  for (const linha of enviadas) {
    assert.ok(linha.telegram_message_id, 'cada envio confirmado precisa do message_id da API');
    assert.ok(linha.sent_at, 'cada envio confirmado precisa de data/hora');
  }
  const comErro = db.all("SELECT * FROM runs WHERE status = 'erro'");
  assert.equal(comErro.length, 1);
  assert.equal(comErro[0].chat_id, CHAT_QUEBRADO);
  assert.match(comErro[0].error, /chat not found/i);

  // Um segundo tick (ex.: cron de novo no mesmo minuto) não reenvia nada.
  const segundoTick = await chamar(portaApp, 'POST', '/api/cron/tick', {
    headers: { 'x-cron-key': CRON_SECRET },
  });
  assert.equal(segundoTick.status, 200);
  assert.equal(segundoTick.corpo.resumo.enviados, 0, 'não pode haver mensagem duplicada');
  assert.equal(fake.recebidas.length, 2);

  const encerrado = await encerrarProcesso(app);
  assert.equal(encerrado.codigo, 0, `o servidor deveria encerrar limpo: ${encerrado.saida}`);
});

test('worker dedicado envia sem servidor web, recupera execução travada e não reenvia ao reiniciar', async (t) => {
  await db.init();
  settings.definir('automation_enabled', '1');
  settings.definir('timezone', FUSO);
  settings.definir('alert_on_failure', '0');

  const fake = criarTelegramFalso();
  const portaFake = await escutar(fake.servidor);
  t.after(() => fake.servidor.close());

  const partes = await minutoEstavel();
  const horario = `${String(partes.hora).padStart(2, '0')}:${String(partes.minuto).padStart(2, '0')}`;
  const token = '444444444:DDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDD';
  const conexao = criarConexao('GRUPO 06H', CHAT_VIP, token);
  const agendamento = criarAgendamento({
    nome: 'Bom dia 06:00',
    mensagem: MENSAGEM,
    horario,
    conexoes: [conexao],
    dias: [partes.diaSemana],
  });

  // Execução que ficou travada em "enviando" porque o processo morreu no meio
  // (agendamento já removido: schedule_id nulo).
  const antigo = new Date(Date.now() - 10 * 60000).toISOString();
  const travada = db.run(
    `INSERT INTO runs (schedule_id, schedule_name, connection_id, connection_name, chat_id, message, bold,
                       run_date, scheduled_time, scheduled_at, status, source, attempts, created_at, updated_at)
     VALUES (NULL, 'Execução interrompida', ?, 'GRUPO 06H', ?, ?, 1, '1999-01-01', '06:00', ?, 'enviando', 'agendador', 0, ?, ?)`,
    [conexao, CHAT_VIP, MENSAGEM, antigo, antigo, antigo]
  );

  const env = {
    DATA_DIR,
    TELEGRAM_API_BASE: `http://127.0.0.1:${portaFake}`,
    TELEGRAM_TIMEOUT_MS: '5000',
  };

  // Primeira execução: nenhum servidor HTTP, apenas o worker.
  const worker = subirProcesso('server/worker.js', env);
  const recebeu = await esperar(() => fake.recebidas.length >= 2, 30000);
  assert.equal(recebeu, true, `o worker deveria enviar o agendamento e recuperar a execução travada (recebidas: ${fake.recebidas.length})`);

  for (const mensagem of fake.recebidas) {
    assert.equal(mensagem.parse_mode, 'HTML');
    assert.equal(mensagem.text, `<b>${MENSAGEM}</b>`);
  }
  assert.equal(fs.existsSync(path.join(DATA_DIR, 'worker-alive')), true, 'o worker deve gravar o sinal de vida');

  const recuperada = db.get('SELECT * FROM runs WHERE id = ?', [travada]);
  assert.equal(recuperada.status, 'enviada', 'a execução travada deve ser recuperada após a queda');
  assert.ok(recuperada.sent_at);

  const parado = await encerrarProcesso(worker);
  assert.equal(parado.codigo, 0, `o worker deveria encerrar limpo no SIGTERM: ${parado.saida}`);

  // Reinício do servidor: nada pode ser reenviado.
  const totalAntes = fake.recebidas.length;
  const workerReiniciado = subirProcesso('server/worker.js', env);
  await new Promise((r) => setTimeout(r, 8000));
  assert.equal(fake.recebidas.length, totalAntes, 'após reiniciar, o worker não pode duplicar mensagens');

  const saudavel = await esperar(() => {
    const heartbeat = settings.obter('worker_heartbeat');
    return Boolean(heartbeat) && Date.now() - new Date(heartbeat).getTime() < 120000;
  }, 15000);
  assert.equal(saudavel, true, 'o heartbeat do worker deve ficar atualizado no banco');

  const encerrado = await encerrarProcesso(workerReiniciado);
  assert.equal(encerrado.codigo, 0);

  // O agendamento do dia gerou exatamente uma execução, confirmada pela API.
  const doAgendamento = db.all('SELECT * FROM runs WHERE schedule_id = ?', [agendamento]);
  assert.equal(doAgendamento.length, 1, 'o agendamento do dia deve gerar exatamente uma execução');
  assert.equal(doAgendamento[0].status, 'enviada');
  assert.ok(doAgendamento[0].telegram_message_id);

  const recuperadaFinal = db.get('SELECT * FROM runs WHERE id = ?', [travada]);
  assert.equal(recuperadaFinal.status, 'enviada', 'a execução recuperada continua enviada após o reinício');
});
