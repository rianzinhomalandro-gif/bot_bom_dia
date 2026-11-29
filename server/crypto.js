'use strict';

/**
 * Criptografia dos tokens de bot do Telegram.
 *
 * - AES-256-GCM (autenticado) com IV aleatório por registro.
 * - A chave vem de APP_ENCRYPTION_KEY (Settings do ambiente) ou, se ausente, é
 *   gerada uma única vez e guardada em data/secret.key (permissão 600).
 * - O token em texto puro nunca sai do servidor: a API devolve apenas a versão
 *   mascarada.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
const KEY_FILE = path.join(DATA_DIR, 'secret.key');

let cachedKey = null;

function carregarChave() {
  if (cachedKey) return cachedKey;
  const envKey = process.env.APP_ENCRYPTION_KEY;
  if (envKey && envKey.trim()) {
    cachedKey = crypto.createHash('sha256').update(envKey.trim()).digest();
    return cachedKey;
  }
  fs.mkdirSync(DATA_DIR, { recursive: true });
  if (fs.existsSync(KEY_FILE)) {
    const conteudo = fs.readFileSync(KEY_FILE, 'utf8').trim();
    if (conteudo.length === 64) {
      cachedKey = Buffer.from(conteudo, 'hex');
      return cachedKey;
    }
  }
  const nova = crypto.randomBytes(32);
  fs.writeFileSync(KEY_FILE, nova.toString('hex'), { mode: 0o600 });
  cachedKey = nova;
  return cachedKey;
}

function criptografar(texto) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', carregarChave(), iv);
  const dados = Buffer.concat([cipher.update(String(texto), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1:${iv.toString('base64')}:${tag.toString('base64')}:${dados.toString('base64')}`;
}

function descriptografar(payload) {
  const partes = String(payload || '').split(':');
  if (partes.length !== 4 || partes[0] !== 'v1') {
    throw new Error('Token armazenado em formato inválido');
  }
  const iv = Buffer.from(partes[1], 'base64');
  const tag = Buffer.from(partes[2], 'base64');
  const dados = Buffer.from(partes[3], 'base64');
  const decipher = crypto.createDecipheriv('aes-256-gcm', carregarChave(), iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(dados), decipher.final()]).toString('utf8');
}

/** Exibe apenas o suficiente para o usuário identificar o token. */
function mascararToken(token) {
  const valor = String(token || '');
  if (valor.length <= 10) return '••••••••';
  return `${valor.slice(0, 4)}••••••••${valor.slice(-4)}`;
}

function tokenValido(token) {
  return typeof token === 'string' && /^\d{5,}:[A-Za-z0-9_-]{20,}$/.test(token.trim());
}

module.exports = { criptografar, descriptografar, mascararToken, tokenValido, KEY_FILE };
