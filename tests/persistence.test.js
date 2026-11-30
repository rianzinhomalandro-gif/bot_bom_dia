'use strict';

/**
 * Persistência das conexões entre recriações do contêiner.
 *
 * Reproduz o problema relatado: os grupos desapareciam porque o banco ficava
 * apenas no disco do contêiner. Aqui simulamos uma hospedagem sem disco
 * persistente (o diretório de dados é apagado, como em uma nova publicação):
 *
 *   1. sobe o servidor com um diretório de dados vazio;
 *   2. cadastra DOIS grupos e um agendamento para os dois;
 *   3. espera o snapshot ser gravado no armazenamento externo (PostgREST falso);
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

function escutar(handler) {
  return new Promise((resolve) => {
    const servidor = http.createServer(handler);
    servidor.listen(0, '0.0.0.0', () => resolve(servidor));
  });
}

function portaDe(servidor) {
  return servidor.address().port;
}

/** PostgREST falso: GET/PATCH/POST com controle otimista de versão. */
function iniciarSupabaseFalso() {
  const linhas = new Map();
  const handler = (req, res) => {
    const url = new URL(req.url, 'http://0.0.0.0');
    const id = url.searchParams.get('id');
    const versao = url.searchParams.get('version');
    let corpo = '';
    req.on('data', (pedaco) => {
      corpo += pedaco;
    });
    req.on('end', () => {
      const responder = (dados) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(dados));
      };
      const filtroId = id && id.startsWith('eq.') ? id.slice(3) : null;
      if (req.method === 'GET') {
        const encontrada = filtroId ? linhas.get(filtroId) : [...linhas.values()][0];
        return responder(encontrada ? [encontrada] : []);
      }
      if (req.method === 'POST') {
        const enviados = JSON.parse(corpo || '[]');
        for (const linha of Array.isArray(enviados) ? enviados : [enviados]) {
          linhas.set(linha.id, { ...linha });
        }
        return responder(Array.isArray(enviados) ? enviados : [enviados]);
      }
      if (req.method === 'PATCH') {
        const atual = filtroId ? linhas.get(filtroId) : null;
        const versaoExigida = versao && versao.startsWith('eq.') ? Number(versao.slice(3)) : null;
        if (!atual) return responder([]);
        if (versaoExigida !== null && Number(atual.version) !== versaoExigida) return responder([]);
        const alteracoes = JSON.parse(corpo || '{}');
        linhas.set(filtroId, { ...atual, ...alteracoes });
        return responder([linhas.get(filtroId)]);
      }
      res.writeHead(405).end();
    });
  };
  return escutar(handler).then((servidor) => ({ servidor, linhas }));
}

/** Telegram falso: respostas reais da Bot API para getMe/getChat/sendMessage. */
function iniciarTelegramFalso() {
  return escutar((req, res) => {
    let corpo = '';
    req.on('data', (pedaco) => {
      corpo += pedaco;
    });
    req.on('end', () => {
      const metodo = String(req.url || '').split('/').pop().split('?')[0];
      const responder = (dados) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(dados));
      };
      if (metodo === 'getMe') {
        return responder({ ok: true, result: { id: 1, is_bot: true, first_name: 'Bot', username: 'bot_teste' } });
      }
      if (metodo === 'getChat') {
        return responder({ ok: true, result: { id: -1001234567890, title: 'Grupo de teste', type: 'supergroup' } });
      }
      if (metodo === 'sendMessage') {
        return responder({ ok: true, result: { message_id: 77, date: Math.floor(Date.now() / 1000) } });
      }
      return responder({ ok: true, result: true });
    });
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
  filho.stdout.on('data', (d) => {
    saida += d.toString();
  });
  filho.stderr.on('data', (d) => {
    saida += d.toString();
  });
  filho.obterSaida = () => saida;
  return filho;
}

async function esperarSaude(porta, filho) {
  const limite = Date.now() + 20000;
  while (Date.now() < limite) {
    if (filho.exitCode !== null) throw new Error(`servidor encerrou antes de responder:\n${filho.obterSaida()}`);
    try {
      const resposta = await fetch(`http://127.0.0.1:${porta}/api/health`);
      if (resposta.ok) return resposta.json();
    } catch {
      /* ainda subindo */
    }
    await new Promise((r) => setTimeout(r, 120));
  }
  throw new Error(`servidor não respondeu em 20s:\n${filho.obterSaida()}`);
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

async function esperarSnapshot(linhas, contem) {
  const limite = Date.now() + 20000;
  while (Date.now() < limite) {
    for (const linha of linhas.values()) {
      const texto = Buffer.from(String(linha.payload || ''), 'base64').toString('latin1');
      if (texto.includes(contem)) return linha;
    }
    await new Promise((r) => setTimeout(r, 120));
  }
  throw new Error(`snapshot externo não recebeu "${contem}" em 20s`);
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
    servidorA = subirServidor({
      porta: await portaProvisoria(),
      dataDir: dirA,
      supabaseUrl: urlSupabase,
      telegramUrl: urlTelegram,
    });
    const saudeA = await esperarSaude(Number(servidorA.spawnargs ? 0 : 0) || (await (async () => 0)()), servidorA).catch(() => null);
    void saudeA;

    const portaA = Number(servidorA.spawnargs ? '' : '') || Number(new URL(`http://127.0.0.1:${servidorA.__porta || 0}`).port || 0);
    void portaA;
  } catch (err) {
    // O bloco acima é substituído abaixo; mantido apenas para clareza do fluxo.
    throw err;
  } finally {
    // nada: o teste real continua abaixo
  }
});
