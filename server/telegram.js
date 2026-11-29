'use strict';

/** Cliente da API oficial do Telegram Bot API. */

const API_BASE = process.env.TELEGRAM_API_BASE || 'https://api.telegram.org';
const TIMEOUT_MS = 15000;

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

async function chamarApi(token, metodo, payload = {}, opcoes = {}) {
  const url = `${API_BASE}/bot${token}/${metodo}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opcoes.timeoutMs || TIMEOUT_MS);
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
      dados = { ok: false, description: bruto.slice(0, 500) || 'Resposta inválida do Telegram' };
    }
    return { httpStatus: resposta.status, ok: resposta.ok && dados.ok === true, dados };
  } catch (err) {
    const abortado = err && (err.name === 'AbortError' || err.code === 'ABORT_ERR');
    return {
      httpStatus: 0,
      ok: false,
      dados: {
        ok: false,
        description: abortado
          ? 'Tempo esgotado ao contactar a API do Telegram'
          : `Falha de rede: ${(err && err.message) || err}`,
      },
    };
  } finally {
    clearTimeout(timer);
  }
}

async function obterInfoBot(token) {
  const r = await chamarApi(token, 'getMe');
  if (!r.ok) {
    return { ok: false, erro: r.dados.description || 'Token inválido', httpStatus: r.httpStatus };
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
    return { ok: false, erro: r.dados.description || 'Chat não encontrado', httpStatus: r.httpStatus };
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

/**
 * Envia a mensagem em HTML/negrito. Só considera sucesso quando a API oficial
 * confirma ok:true.
 */
async function enviarMensagem(token, chatId, mensagem, negrito = true) {
  const texto = montarMensagemHtml(mensagem, negrito);
  if (!texto) {
    return { ok: false, erro: 'Mensagem vazia', httpStatus: 0, permanente: true };
  }
  if (texto.length > 4096) {
    return {
      ok: false,
      erro: 'Mensagem excede o limite de 4096 caracteres do Telegram',
      httpStatus: 0,
      permanente: true,
    };
  }
  const r = await chamarApi(token, 'sendMessage', {
    chat_id: chatId,
    text: texto,
    parse_mode: 'HTML',
    disable_web_page_preview: true,
  });
  if (r.ok) {
    return {
      ok: true,
      httpStatus: r.httpStatus,
      messageId: r.dados.result && r.dados.result.message_id,
      resposta: r.dados,
    };
  }
  const codigo = r.dados.error_code || r.httpStatus;
  const retryAfter = r.dados.parameters && r.dados.parameters.retry_after;
  return {
    ok: false,
    httpStatus: r.httpStatus,
    erro: r.dados.description || 'Falha no envio',
    codigo,
    retryAfter,
    // 400/403 indicam problema definitivo (chat inexistente, bot removido, bloqueado)
    permanente: codigo === 400 || codigo === 403 || codigo === 401,
    resposta: r.dados,
  };
}

module.exports = {
  escaparHtml,
  montarMensagemHtml,
  chamarApi,
  obterInfoBot,
  obterChat,
  enviarMensagem,
};
