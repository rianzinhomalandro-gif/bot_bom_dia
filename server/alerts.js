'use strict';

/**
 * Alertas operacionais pelo próprio Telegram.
 *
 * Quando um envio falha de forma definitiva (token inválido, bot removido do
 * grupo, chat errado) ou o agendador registra um erro, o sistema avisa em um
 * chat de administração. Usa uma conexão já cadastrada (com token criptografado
 * no banco), escolhida em Configurações, e cai para a primeira conexão válida.
 *
 * O mesmo tipo de alerta é limitado a um envio a cada 10 minutos para não
 * inundar o chat quando vários grupos falham juntos.
 */

const db = require('./db');
const settings = require('./settings');
const crypto = require('./crypto');
const telegram = require('./telegram');

const INTERVALO_MIN_MS = 10 * 60 * 1000;
const ultimos = new Map();

function habilitado() {
  return settings.obter('alert_on_failure') === '1';
}

/** Conexão usada para entregar os alertas (preferência: Configurações). */
function conexaoDeAlerta() {
  const escolhida = Number(settings.obter('alert_connection_id') || 0);
  if (Number.isInteger(escolhida) && escolhida > 0) {
    const conexao = db.get('SELECT * FROM connections WHERE id = ?', [escolhida]);
    if (conexao) return conexao;
  }
  return db.get("SELECT * FROM connections WHERE status = 'ok' ORDER BY id ASC LIMIT 1");
}

function podeEnviar(chave) {
  const ultimo = ultimos.get(chave) || 0;
  return Date.now() - ultimo >= INTERVALO_MIN_MS;
}

/**
 * Envia um alerta. Nunca lança: uma falha no alerta não pode interromper o
 * agendador nem o envio das mensagens programadas.
 */
async function enviarAlerta(chave, mensagem, opcoes = {}) {
  try {
    if (!habilitado()) return { ok: false, ignorado: true, motivo: 'alertas_desativados' };
    if (!opcoes.forcar && !podeEnviar(chave)) {
      return { ok: false, ignorado: true, motivo: 'limite_de_frequencia' };
    }
    const conexao = conexaoDeAlerta();
    if (!conexao) return { ok: false, ignorado: true, motivo: 'sem_conexao_para_alertar' };

    let token;
    try {
      token = crypto.descriptografar(conexao.token_enc);
    } catch (err) {
      return { ok: false, erro: `Token da conexão de alerta ilegível: ${err.message}` };
    }

    ultimos.set(chave, Date.now());
    const texto = `⚠️ Automação Telegram\n${String(mensagem || '').slice(0, 3500)}`;
    const resultado = await telegram.enviarMensagem(token, conexao.chat_id, texto, false);
    db.registrarLog(
      resultado.ok ? 'warn' : 'error',
      'alerta.envio',
      `${chave}: ${resultado.ok ? 'alerta entregue' : `falha ao entregar alerta (${resultado.erro})`}`
    );
    return { ok: resultado.ok, erro: resultado.erro || null, conexao: conexao.name };
  } catch (err) {
    console.error('[alertas]', err.message);
    return { ok: false, erro: err.message };
  }
}

function resetarLimites() {
  ultimos.clear();
}

module.exports = { enviarAlerta, conexaoDeAlerta, habilitado, resetarLimites, INTERVALO_MIN_MS };
