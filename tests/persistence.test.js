'use strict';

/**
 * Persistência das conexões entre recriações do contêiner.
 *
 * Reproduz o problema relatado (grupos desapareciam sozinhos). A causa era o
 * banco viver apenas no disco do contêiner, que é descartado a cada publicação.
 * Aqui simulamos essa hospedagem: o diretório de dados é apagado e o servidor
 * sobe de novo em outro diretório vazio.
 *
 *   1. sobe o servidor com DATA_DIR vazio;
 *   2. cadastra DOIS grupos e um agendamento para os dois;
 *   3. espera o snapshot chegar ao armazenamento externo (PostgREST falso);
 *   4. mata o processo com SIGKILL e APAGA o diretório de dados;
 *   5. sobe o servidor de novo com outro diretório vazio;
 *   6. confirma que os dois grupos e o agendamento voltaram, sem expor tokens.
 */

const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const RAIZ = path.join(__dirname, '..');
const TOKEN_A = '123456789:AAHfakeTokenPersistenciaGrupoVip1234567890';
const TOKEN_B = '987654321:AAHfakeTokenPersistenciaGrupoGratis098765';
const CHAT_A = '-1001234567890';
const CHAT_B = '-1009876543210';

function escutar(handler) {
  return new Promise((resolve) => {
    const servidor = http.createServer(handler);
    servidor.listen(0, '0.0.0.0', () => resolve(servidor));
  });
}

function portaDe(servidor) {
  return servidor.address().port;
}

function lerCorpo(req) {
  return new Promise((resolve) => {
    let corpo = '';
    req.on('data', (pedaco) => {
      corpo += pedaco;
    });
    req.on('end', () => resolve(corpo));
  });
}

/** PostgREST falso: GET, POST (upsert) e PATCH com controle otimista de versão. */
function iniciarSupabaseFalso() {
  const linhas = new Map();
  const handler = async (req, res) => {
    const url = new URL(req.url, 'http://0.0.0.0');
    const id = url.searchParams.get('id');
    const versao = url.searchParams.get('version');
    const filtroId = id && id.startsWith('eq.') ? id.slice(3) : null;
    const corpo = await lerCorpo(req);
    const responder = (dados) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(dados));
    };

    if (req.method === 'GET') {
      const encontrada = filtroId ? linhas.get(filtroId) : [...linhas.values()][0];
      return responder(encontrada ? [encontrada] : []);
    }

    if (req.method === 'POST') {
      const enviados = JSON.parse(corpo || '[]');
      const lista = Array.isArray(enviados) ? enviados : [enviados];
      for (const linha of lista) linhas.set(linha.id, { ...linha });
      return responder(lista);
    }

    if (req.method === 'PATCH') {
      const atual = filtroId ? linhas.get(filtroId) : null;
      if (!atual) return responder([]);
      const versaoExigida = versao && versao.startsWith('eq.') ? Number(versao.slice(3)) : null;
      if (versaoExigida !== null && Number(atual.version) !== versaoExigida) return responder([]);
      const alteracoes = JSON.parse(corpo || '{}');
      linhas.set(filtroId, { ...atual, ...alteracoes });
      return responder([linhas.get(filtroId)]);
    }

    res.writeHead(405).end();
    return undefined;
  };
  return escutar(handler).then((servidor) => ({ servidor, linhas }));
}

/** Telegram falso: respostas no formato real da Bot API. */
function iniciarTelegramFalso() {
  return escutar(async (req, res) => {
    await lerCorpo(req);
    const metodo = String(req.url || '').split('/').pop().split('?')[0];
    const responder = (dados) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(dados));
    };
    if (metodo === 'getMe') {
      return responder({ ok: true, result: { id: 1, is_bot: true, first_name: 'Bot', username: 'bot_teste' } });
    }
    if (metodo === 'getChat') {
      return responder({ ok: true, result: { id: Number(CHAT_A), title: 'Grupo de teste', type: 'supergroup' } });
    }
    if (metodo === 'sendMessage') {
      return responder({ ok: true, result: { message_id: 77, date: Math.floor(Date.now() / 1000) } });
    }
    return responder({ ok: true, result: true });
  });
}

function portaProvisoria() {
  return new Promise((resolve) => {
    const servidor = http.createServer();
    servidor.listen(0, '0.0.0.0', () => {
      const porta = portaDe(servidor);
      servidor.close(() => resolve(porta));
    });
  });
}

function subirServidor({ porta, dataDir, supabaseUrl, telegramUrl }) {
  const filho = spawn(process.execPath, [path.join(RAIZ, 'server', 'index.js')], {
    cwd: RAIZ,
    env: {
      ...process.env,
      PORT: String(porta),
      DATA_DIR: dataDir,
      APP_SECRET: 'segredo-de-teste-persistencia',
      APP_PASSWORD: '',
      DISABLE_INTERNAL_SCHEDULER: '1',
      SUPABASE_URL: supabaseUrl,
      SUPABASE_SERVICE_ROLE_KEY: 'chave-de-servico-de-teste',
      SNAPSHOT_SYNC_MS: '60',
      TELEGRAM_API_BASE: telegramUrl,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let saida = '';
  filho.stdout.on('data', (pedaco) => {
    saida += pedaco.toString();
  });
  filho.stderr.on('data', (pedaco) => {
    saida += pedaco.toString();
  });
  filho.obterSaida = () => saida;
  return filho;
}

async function esperarSaude(porta, filho) {
  const limite = Date.now() + 25000;
  while (Date.now() < limite) {
    if (filho.exitCode !== null) {
      throw new Error(`servidor encerrou antes de responder (código ${filho.exitCode}):\n${filho.obterSaida()}`);
    }
    try {
      const resposta = await fetch(`http://127.0.0.1:${porta}/api/health`);
      if (resposta.ok) return resposta.json();
    } catch {
      /* ainda subindo */
    }
    await new Promise((r) => setTimeout(r, 120));
  }
  throw new Error(`servidor não respondeu em 25s:\n${filho.obterSaida()}`);
}

async function chamar(porta, caminho, opcoes = {}) {
  const resposta = await fetch(`http://127.0.0.1:${porta}${caminho}`, {
    method: opcoes.method || 'GET',
    headers: { 'content-type': 'application/json' },
    body: opcoes.body === undefined ? undefined : JSON.stringify(opcoes.body),
  });
  const dados = await resposta.json().catch(() => ({}));
  return { status: resposta.status, dados };
}

function encerrarProcesso(filho, sinal = 'SIGKILL') {
  return new Promise((resolve) => {
    if (!filho || filho.exitCode !== null) return resolve();
    filho.once('exit', () => resolve());
    filho.kill(sinal);
    setTimeout(() => {
      try {
        filho.kill('SIGKILL');
      } catch {
        /* já encerrado */
      }
      resolve();
    }, 3000).unref();
  });
}

async function esperarSnapshot(linhas, contem) {
  const limite = Date.now() + 25000;
  while (Date.now() < limite) {
    for (const linha of linhas.values()) {
      const texto = Buffer.from(String(linha.payload || ''), 'base64').toString('latin1');
      if (texto.includes(contem)) return linha;
    }
    await new Promise((r) => setTimeout(r, 120));
  }
  throw new Error(`snapshot externo não recebeu "${contem}" em 25s`);
}

test('conexões e agendamentos sobrevivem à recriação do contêiner (snapshot durável)', async () => {
  const supabase = await iniciarSupabaseFalso();
  const telegram = await iniciarTelegramFalso();
  const urlSupabase = `http://127.0.0.1:${portaDe(supabase.servidor)}`;
  const urlTelegram = `http://127.0.0.1:${portaDe(telegram)}`;
  const dirA = fs.mkdtempSync(path.join(os.tmpdir(), 'automacao-a-'));
  const dirB = fs.mkdtempSync(path.join(os.tmpdir(), 'automacao-b-'));
  let servidorA = null;
  let servidorB = null;

  try {
    /* ---------- 1. primeiro "contêiner": cadastro normal pelo painel ---------- */
    const portaA = await portaProvisoria();
    servidorA = subirServidor({ porta: portaA, dataDir: dirA, supabaseUrl: urlSupabase, telegramUrl: urlTelegram });
    const saudeA = await esperarSaude(portaA, servidorA);
    assert.equal(saudeA.persistencia.modo, 'durable', 'persistência deveria estar no modo durável');

    const conexaoA = await chamar(portaA, '/api/connections', {
      method: 'POST',
      body: { nome: 'GRUPO VIP', chatId: CHAT_A, token: TOKEN_A },
    });
    assert.equal(conexaoA.status, 201, JSON.stringify(conexaoA.dados));

    const conexaoB = await chamar(portaA, '/api/connections', {
      method: 'POST',
      body: { nome: 'GRUPO GRÁTIS', chatId: CHAT_B, token: TOKEN_B },
    });
    assert.equal(conexaoB.status, 201, JSON.stringify(conexaoB.dados));

    const ids = [conexaoA.dados.connection.id, conexaoB.dados.connection.id];
    const agendamento = await chamar(portaA, '/api/schedules', {
      method: 'POST',
      body: {
        name: 'Bom dia família',
        message: 'Bom dia Família que hoje seja mais um dia abençoado ✅️',
        time: '06:00',
        connection_ids: ids,
        days: [0, 1, 2, 3, 4, 5, 6],
        bold: true,
        active: true,
      },
    });
    assert.equal(agendamento.status, 201, JSON.stringify(agendamento.dados));

    // O snapshot só é considerado salvo quando o conteúdo realmente chegou fora
    // do contêiner (aqui, no PostgREST falso) — inclusive o agendamento.
    await esperarSnapshot(supabase.linhas, 'GRUPO VIP');
    await esperarSnapshot(supabase.linhas, 'Bom dia Fam');

    /* ---------- 2. contêiner destruído: processo morto e disco apagado ---------- */
    await encerrarProcesso(servidorA, 'SIGKILL');
    servidorA = null;
    fs.rmSync(dirA, { recursive: true, force: true });
    assert.equal(fs.existsSync(dirA), false, 'diretório de dados deveria ter sido removido');

    /* ---------- 3. novo contêiner, disco vazio: dados devem voltar ---------- */
    const portaB = await portaProvisoria();
    servidorB = subirServidor({ porta: portaB, dataDir: dirB, supabaseUrl: urlSupabase, telegramUrl: urlTelegram });
    const saudeB = await esperarSaude(portaB, servidorB);
    assert.equal(saudeB.persistencia.modo, 'durable');
    assert.equal(saudeB.persistencia.hidratado, true, 'hidratação deveria ter ocorrido');

    const conexoes = await chamar(portaB, '/api/connections');
    assert.equal(conexoes.status, 200);
    assert.equal(conexoes.dados.connections.length, 2, 'os dois grupos devem continuar cadastrados');
    const nomes = conexoes.dados.connections.map((c) => c.name).sort();
    assert.deepEqual(nomes, ['GRUPO GRÁTIS', 'GRUPO VIP']);
    for (const conexao of conexoes.dados.connections) {
      assert.equal(conexao.token, undefined, 'o token nunca pode aparecer na API');
      assert.equal(conexao.token_enc, undefined, 'o token cifrado não deve sair do servidor');
    }

    const agendamentos = await chamar(portaB, '/api/schedules');
    assert.equal(agendamentos.status, 200);
    assert.equal(agendamentos.dados.schedules.length, 1, 'o agendamento deve continuar existindo');
    const restaurado = agendamentos.dados.schedules[0];
    assert.equal(restaurado.time, '06:00');
    assert.equal(restaurado.connection_ids.length, 2, 'o agendamento deve continuar apontando para os dois grupos');
    assert.equal(restaurado.bold, true, 'o negrito deve continuar ativo');

    /* ---------- 4. editar e excluir continuam funcionando após a restauração ---------- */
    const edicao = await chamar(portaB, `/api/connections/${ids[0]}`, {
      method: 'PUT',
      body: { nome: 'GRUPO VIP RENOMEADO', chatId: CHAT_A },
    });
    assert.equal(edicao.status, 200, JSON.stringify(edicao.dados));
    assert.equal(edicao.dados.connection.name, 'GRUPO VIP RENOMEADO');

    const exclusao = await chamar(portaB, `/api/connections/${ids[1]}`, { method: 'DELETE' });
    assert.equal(exclusao.status, 200, JSON.stringify(exclusao.dados));

    const depois = await chamar(portaB, '/api/connections');
    assert.equal(depois.dados.connections.length, 1);
    assert.equal(depois.dados.connections[0].name, 'GRUPO VIP RENOMEADO');

    // A alteração também precisa chegar ao armazenamento externo.
    await esperarSnapshot(supabase.linhas, 'GRUPO VIP RENOMEADO');
  } finally {
    await encerrarProcesso(servidorA);
    await encerrarProcesso(servidorB);
    supabase.servidor.close();
    telegram.close();
    fs.rmSync(dirA, { recursive: true, force: true });
    fs.rmSync(dirB, { recursive: true, force: true });
  }
});
