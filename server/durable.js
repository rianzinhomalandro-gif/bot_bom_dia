'use strict';

/**
 * Persistência durável das conexões e agendamentos.
 *
 * PROBLEMA QUE ISSO RESOLVE
 * O banco (SQLite via sql.js) vive em `data/` DENTRO do contêiner. Em hospedagem
 * sem disco persistente (plano Free do AppJet), toda publicação/reinício recria
 * o contêiner a partir da imagem e o diretório volta vazio: as conexões, tokens
 * e agendamentos desapareciam. Nenhuma alteração no frontend resolveria isso.
 *
 * SOLUÇÃO
 * Depois de cada gravação local, o arquivo do banco é enviado como snapshot
 * (base64) para uma tabela externa (Supabase/PostgREST, fora do contêiner). No
 * boot, se o banco local estiver vazio e existir snapshot remoto, o banco é
 * restaurado ANTES de o servidor começar a atender. Assim os dados sobrevivem a
 * novas publicações, reinícios e recriação do contêiner.
 *
 * A gravação usa controle otimista de versão (PATCH ...&version=eq.N) para que
 * uma instância antiga não sobrescreva um snapshot mais novo.
 *
 * Configuração (Settings → Environment variables):
 *   SUPABASE_URL               https://<projeto>.supabase.co
 *   SUPABASE_SERVICE_ROLE_KEY  chave de serviço (nunca vai para o navegador)
 * Opcionais:
 *   SNAPSHOT_ID        identificador do snapshot (padrão: automacao-telegram)
 *   SNAPSHOT_TABLE     nome da tabela (padrão: app_snapshots)
 *   SNAPSHOT_SYNC_MS   debounce do envio (padrão: 700)
 *
 * Sem essas variáveis o sistema continua funcionando com o arquivo local, mas
 * /api/health passa a informar modo "local-efemera" — ou seja, o painel avisa
 * honestamente que os dados podem ser perdidos em uma nova publicação.
 */

const db = require('./db');

const ID = String(process.env.SNAPSHOT_ID || 'automacao-telegram').trim();
const TABELA = String(process.env.SNAPSHOT_TABLE || 'app_snapshots').trim();
const BASE = String(process.env.SUPABASE_URL || '').trim().replace(/\/+$/, '');
const CHAVE = String(process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
const INTERVALO_MS = Number(process.env.SNAPSHOT_SYNC_MS) || 700;
const TIMEOUT_MS = Number(process.env.SNAPSHOT_TIMEOUT_MS) || 10000;

const configurado = Boolean(BASE && CHAVE);

let versaoConhecida = 0;
let timer = null;
let pendente = false;
let enviando = false;
let aplicandoRemoto = false;
let hidratado = false;
let ultimoSyncEm = null;
let ultimoErro = null;

const DICA =
  'Configure SUPABASE_URL e SUPABASE_SERVICE_ROLE_KEY (Settings → Supabase) para que conexões, tokens e agendamentos sobrevivam a novas publicações do AppJet.';

function estado() {
  return {
    modo: configurado ? 'durable' : 'local-efemera',
    configurado,
    tabela: configurado ? `${TABELA}#${ID}` : null,
    versao: versaoConhecida,
    hidratado,
    ultimoSyncEm,
    ultimoErro,
    dica: configurado ? null : DICA,
  };
}

async function requisitar(metodo, query, corpo, headersExtra = {}) {
  const url = `${BASE}/rest/v1/${TABELA}${query}`;
  let resposta;
  try {
    resposta = await fetch(url, {
      method: metodo,
      headers: {
        apikey: CHAVE,
        authorization: `Bearer ${CHAVE}`,
        'content-type': 'application/json',
        accept: 'application/json',
        ...headersExtra,
      },
      body: corpo === undefined ? undefined : JSON.stringify(corpo),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (err) {
    const motivo = err && err.name === 'TimeoutError' ? `sem resposta em ${TIMEOUT_MS}ms` : err.message;
    throw new Error(`snapshot externo inacessível (${motivo})`);
  }
  const texto = await resposta.text();
  if (!resposta.ok) {
    const dicaTabela = /PGRST205|does not exist|relation .* not exist/i.test(texto)
      ? ' — crie a tabela com o SQL de deploy/supabase-snapshot.sql'
      : '';
    throw new Error(`snapshot externo respondeu ${resposta.status}${dicaTabela}: ${texto.slice(0, 180)}`);
  }
  if (!texto) return [];
  try {
    return JSON.parse(texto);
  } catch {
    return [];
  }
}

async function lerRemoto() {
  const linhas = await requisitar('GET', `?id=eq.${encodeURIComponent(ID)}&select=id,payload,version,updated_at`);
  return Array.isArray(linhas) && linhas.length ? linhas[0] : null;
}

async function gravarRemoto(payload) {
  const agora = new Date().toISOString();
  let alvo = versaoConhecida + 1;
  const corpo = () => ({ id: ID, payload, version: alvo, origem: `pid-${process.pid}`, updated_at: agora });

  if (versaoConhecida > 0) {
    const atualizadas = await requisitar(
      'PATCH',
      `?id=eq.${encodeURIComponent(ID)}&version=eq.${versaoConhecida}`,
      corpo(),
      { Prefer: 'return=representation' }
    );
    if (Array.isArray(atualizadas) && atualizadas.length) {
      versaoConhecida = alvo;
      return;
    }
  }

  const atual = await lerRemoto();
  if (!atual) {
    await requisitar('POST', '?on_conflict=id', [corpo()], {
      Prefer: 'resolution=merge-duplicates,return=representation',
    });
    versaoConhecida = alvo;
    return;
  }

  // Outra instância gravou: assume a versão dela e regrava por cima com +1.
  versaoConhecida = Number(atual.version) || 0;
  alvo = versaoConhecida + 1;
  const novas = await requisitar(
    'PATCH',
    `?id=eq.${encodeURIComponent(ID)}&version=eq.${versaoConhecida}`,
    corpo(),
    { Prefer: 'return=representation' }
  );
  if (!Array.isArray(novas) || !novas.length) {
    throw new Error('conflito ao gravar o snapshot durável (outra instância atualizou ao mesmo tempo)');
  }
  versaoConhecida = alvo;
}

async function sincronizarAgora() {
  if (!configurado) return { ok: false, erro: DICA };
  if (enviando) return { ok: true, versao: versaoConhecida, ignorado: 'envio em andamento' };
  enviando = true;
  try {
    const payload = db.exportarBytes().toString('base64');
    await gravarRemoto(payload);
    pendente = false;
    ultimoSyncEm = new Date().toISOString();
    ultimoErro = null;
    return { ok: true, versao: versaoConhecida };
  } catch (err) {
    ultimoErro = err.message;
    pendente = true;
    return { ok: false, erro: err.message };
  } finally {
    enviando = false;
  }
}

function agendar() {
  if (!configurado || aplicandoRemoto) return;
  pendente = true;
  if (timer) return;
  timer = setTimeout(() => {
    timer = null;
    sincronizarAgora().catch((err) => {
      ultimoErro = err.message;
    });
  }, INTERVALO_MS);
  if (typeof timer.unref === 'function') timer.unref();
}

function contarRegistrosLocais() {
  const linha = db.get(
    'SELECT (SELECT COUNT(*) FROM connections) AS conexoes, (SELECT COUNT(*) FROM schedules) AS agendamentos'
  );
  return ((linha && linha.conexoes) || 0) + ((linha && linha.agendamentos) || 0);
}

function aplicarRemoto(payload) {
  const buffer = Buffer.from(String(payload || ''), 'base64');
  if (buffer.length < 16 || buffer.subarray(0, 15).toString('latin1') !== 'SQLite format 3') {
    throw new Error('snapshot remoto inválido (não é um banco SQLite)');
  }
  aplicandoRemoto = true;
  try {
    db.substituirConteudo(buffer);
  } finally {
    aplicandoRemoto = false;
  }
}

/** Roda antes do servidor começar a atender: restaura o que existir fora do contêiner. */
async function iniciar() {
  db.aoPersistir(agendar);
  if (!configurado) {
    console.warn(`[persistencia] modo local (efêmero). ${DICA}`);
    return estado();
  }
  try {
    const remoto = await lerRemoto();
    const locais = contarRegistrosLocais();
    if (remoto && remoto.payload && locais === 0) {
      aplicarRemoto(remoto.payload);
      versaoConhecida = Number(remoto.version) || 0;
      hidratado = true;
      console.log(
        `[persistencia] banco restaurado do snapshot durável (versão ${versaoConhecida}, ${contarRegistrosLocais()} registros).`
      );
      return estado();
    }
    if (remoto) versaoConhecida = Number(remoto.version) || 0;
    hidratado = true;
    const resultado = await sincronizarAgora();
    if (!resultado.ok) console.error('[persistencia] falha ao gravar snapshot inicial:', resultado.erro);
    else console.log(`[persistencia] snapshot durável ativo (versão ${versaoConhecida}).`);
  } catch (err) {
    ultimoErro = err.message;
    console.error('[persistencia] falha na hidratação:', err.message);
  }
  return estado();
}

/** Garante o envio do último estado antes de encerrar (deploy/restart). */
async function encerrar() {
  if (timer) {
    clearTimeout(timer);
    timer = null;
  }
  if (!configurado || !pendente) return;
  await sincronizarAgora().catch(() => {});
}

module.exports = {
  iniciar,
  encerrar,
  agendar,
  sincronizarAgora,
  estado,
  configurado: () => configurado,
};
