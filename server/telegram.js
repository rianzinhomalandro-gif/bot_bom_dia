'use strict';

/** Cliente da API oficial do Telegram Bot API. */

const API_BASE = process.env.TELEGRAM_API_BASE || 'https://api.telegram.org';

/**
 * Tempo máximo de cada chamada ao Telegram.
 *
 * Antes eram 15s fixos. Quando a API oficial demorava (ou a rede oscilava), a
 * requisição ficava pendurada e o proxy do host devolvia uma página HTML de
 * timeout — que o painel mostrava como "Resposta inválida do servidor".
 * Com um limite curto e explícito devolvemos o erro real rapidamente.
 */
const TIMEOUT_MS = Math.max(2000, Number(process.env.TELEGRAM_TIMEOUT_MS) || 8000);

/** Espera máxima aceitável para repetir um envio barrado por 429. */
const ESPERA_MAXIMA_429_MS = 3000;

function escaparHtml(texto) {
  return String(texto)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/**
 * Monta o HTML aceito pela API oficial. A mensagem é enviada em negrito por
 * padrão, preservando emojis, pontuação, espaços e quebras de linha.
 */
function montarMensagemHtml(mensagem, negrito = true) {
  const texto = escaparHtml(String(mensagem == null ? '' : mensagem).replace(/\r\n/g, '\n').trim());
  if (!texto) return '';
  return negrito ? `<b>${texto}</b>` : texto;
}

/**
 * Traduz a resposta da API oficial em uma explicação útil, mantendo a
 * descrição original do Telegram entre parênteses quando ela existe.
 */
function descreverErro(codigo, descricao, retryAfter) {
  const original = String(descricao || '').trim();
  const minusculo = original.toLowerCase();
  const sufixo = original ? ` (${original})` : '';

  if (codigo === 401) {
    return 'Token do bot inválido ou revogado. Copie o token atual em @BotFather e salve a conexão novamente.';
  }
  if (codigo === 429) {
    return `Limite de requisições do Telegram atingido${retryAfter ? `. Tente novamente em ${retryAfter}s` : ''}.`;
  }
  if (minusculo.includes('chat not found')) {
    return `Chat ID não encontrado. Confira o ID do grupo e se o bot foi adicionado a ele${sufixo}.`;
  }
  if (minusculo.includes('not enough rights') || minusculo.includes('have no rights')) {
    return `O bot não tem permissão para enviar mensagens neste grupo. Conceda a permissão "Enviar mensagens" ao bot${sufixo}.`;
  }
  if (minusculo.includes('bot was blocked') || minusculo.includes('user is deactivated')) {
    return `O bot foi bloqueado ou removido deste chat${sufixo}.`;
  }
  if (minusculo.includes('chat_write_forbidden') || minusculo.includes('not a member')) {
    return `O bot não participa deste chat. Adicione o bot ao grupo${sufixo}.`;
  }
  if (codigo === 403) {
    return `O Telegram recusou o envio por falta de permissão do bot neste chat${sufixo}.`;
  }
  if (codigo === 400) {
    return original || 'O Telegram recusou a mensagem (400).';
  }
  return original || 'Falha no envio pela API do Telegram.';
}

function codigoErro(httpStatus, dados) {
  return Number(dados && dados.error_code) || Number(httpStatus) || 0;
}

async function chamarApi(token, metodo, payload = {}, opcoes = {}) {
  const url = `${API_BASE}/bot${token}/${metodo}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opcoes.timeoutMs || TIMEOUT_MS);
  const inicio = Date.now();
  try {
    const resposta = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    const bruto = await resposta.text();
    let dados;
    try {
      dados = JSON.parse(bruto);
    } catch {
      dados = {
        ok: false,
        error_code: resposta.status,
        description: bruto.slice(0, 300) || `HTTP ${resposta.status} sem corpo JSON`,
      };
    }
    return {
      httpStatus: resposta.status,
      ok: resposta.ok && dados.ok === true,
      dados,
      duracaoMs: Date.now() - inicio,
    };
  } catch (err) {
    const abortado = err && (err.name === 'AbortError' || err.code === 'ABORT_ERR');
    return {
      httpStatus: 0,
      ok: false,
      duracaoMs: Date.now() - inicio,
      dados: {
        ok: false,
        error_code: abortado ? 408 : 0,
        description: abortado
          ? `Tempo esgotado ao contactar a API do Telegram (${TIMEOUT_MS}ms)`
          : `Falha de rede ao contactar a API do Telegram: ${(err && err.message) || err}`,
      },
    };
  } finally {
    clearTimeout(timer);
  }
}

async function obterInfoBot(token) {
  const r = await chamarApi(token, 'getMe');
  if (!r.ok) {
    const codigo = codigoErro(r.httpStatus, r.dados);
    return {
      ok: false,
      erro: descreverErro(codigo, r.dados.description),
      codigo,
      httpStatus: r.httpStatus,
      resposta: r.dados,
    };
  }
  return {
    ok: true,
    httpStatus: r.httpStatus,
    botId: r.dados.result.id,
    username: r.dados.result.username,
    nome: r.dados.result.first_name,
    resposta: r.dados,
  };
}

async function obterChat(token, chatId) {
  const r = await chamarApi(token, 'getChat', { chat_id: chatId });
  if (!r.ok) {
    const codigo = codigoErro(r.httpStatus, r.dados);
    return {
      ok: false,
      erro: descreverErro(codigo, r.dados.description),
      codigo,
      httpStatus: r.httpStatus,
      resposta: r.dados,
    };
  }
  return {
    ok: true,
    httpStatus: r.httpStatus,
    chatId: r.dados.result.id,
    titulo: r.dados.result.title || r.dados.result.username || r.dados.result.first_name,
    tipo: r.dados.result.type,
    resposta: r.dados,
  };
}

function dormir(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Envia a mensagem em HTML/negrito. Só considera sucesso quando a API oficial
 * confirma ok:true — nunca presume envio.
 */
async function enviarMensagem(token, chatId, mensagem, negrito = true, opcoes = {}) {
  const texto = montarMensagemHtml(mensagem, negrito);
  if (!texto) {
    return { ok: false, erro: 'Mensagem vazia: escreva algum texto antes de enviar.', httpStatus: 0, permanente: true };
  }
  if (texto.length > 4096) {
    return {
      ok: false,
      erro: `Mensagem excede o limite de 4096 caracteres do Telegram (${texto.length}).`,
      httpStatus: 0,
      permanente: true,
    };
  }

  const payload = {
    chat_id: chatId,
    text: texto,
    parse_mode: 'HTML',
    disable_web_page_preview: true,
  };

  let r = await chamarApi(token, 'sendMessage', payload);
  let codigo = codigoErro(r.httpStatus, r.dados);
  let retryAfter = r.dados && r.dados.parameters && r.dados.parameters.retry_after;

  // 429 com espera curta: repete uma vez para o envio imediato não falhar à toa.
  if (!r.ok && codigo === 429 && opcoes.repetir429 !== false) {
    const esperaMs = Math.min(Number(retryAfter || 1) * 1000, ESPERA_MAXIMA_429_MS);
    if (esperaMs > 0) {
      await dormir(esperaMs);
      r = await chamarApi(token, 'sendMessage', payload);
      codigo = codigoErro(r.httpStatus, r.dados);
      retryAfter = r.dados && r.dados.parameters && r.dados.parameters.retry_after;
    }
  }

  if (r.ok) {
    return {
      ok: true,
      httpStatus: r.httpStatus,
      duracaoMs: r.duracaoMs,
      messageId: r.dados.result && r.dados.result.message_id,
      resposta: r.dados,
    };
  }

  return {
    ok: false,
    httpStatus: r.httpStatus,
    duracaoMs: r.duracaoMs,
    erro: descreverErro(codigo, r.dados && r.dados.description, retryAfter),
    erroTelegram: (r.dados && r.dados.description) || null,
    codigo,
    retryAfter,
    // 400/401/403 são definitivos: repetir não resolve (chat errado, token
    // inválido ou bot sem permissão). 429/5xx/rede são temporários.
    permanente: codigo === 400 || codigo === 401 || codigo === 403 || codigo === 404,
    resposta: r.dados,
  };
}

module.exports = {
  escaparHtml,
  montarMensagemHtml,
  descreverErro,
  chamarApi,
  obterInfoBot,
  obterChat,
  enviarMensagem,
  TIMEOUT_MS,
};
