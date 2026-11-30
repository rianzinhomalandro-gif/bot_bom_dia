'use strict';

const db = require('./db');
const { fusoValido } = require('./time');

const PADROES = {
  timezone: 'America/Bahia',
  automation_enabled: '1',
  grace_minutes: '60',
  max_attempts: '5',
  retention_days: '90',
  bold_default: '1',
  alert_on_failure: '1',
  alert_connection_id: '',
};

const NUMERICAS = {
  grace_minutes: { min: 0, max: 720 },
  max_attempts: { min: 1, max: 10 },
  retention_days: { min: 0, max: 3650 },
  alert_connection_id: { min: 0, max: 1000000000 },
};

const CHAVES_PERMITIDAS = Object.keys(PADROES);

function lerTodas() {
  const mapa = { ...PADROES };
  for (const linha of db.all('SELECT key, value FROM settings')) {
    if (linha.key in PADROES) mapa[linha.key] = linha.value;
  }
  return mapa;
}

function obter(chave) {
  const linha = db.get('SELECT value FROM settings WHERE key = ?', [chave]);
  return linha ? linha.value : PADROES[chave];
}

function definir(chave, valor) {
  db.run('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', [
    chave,
    String(valor),
  ]);
}

function validar(atualizacoes) {
  const limpo = {};
  const erros = [];
  for (const [chave, valorBruto] of Object.entries(atualizacoes || {})) {
    if (!CHAVES_PERMITIDAS.includes(chave)) continue;
    const valor = valorBruto === null || valorBruto === undefined ? '' : String(valorBruto).trim();
    if (chave === 'timezone') {
      if (!fusoValido(valor)) {
        erros.push('Fuso horário inválido. Use o formato IANA, por exemplo America/Bahia.');
        continue;
      }
      limpo.timezone = valor;
    } else if (chave === 'automation_enabled' || chave === 'bold_default' || chave === 'alert_on_failure') {
      limpo[chave] = valor === '1' || valor === 'true' || valor === 'on' ? '1' : '0';
    } else if (chave in NUMERICAS) {
      const numero = Number(valor);
      const regra = NUMERICAS[chave];
      if (!Number.isFinite(numero) || numero < regra.min || numero > regra.max) {
        erros.push(`Valor inválido para ${chave} (entre ${regra.min} e ${regra.max}).`);
        continue;
      }
      limpo[chave] = String(Math.round(numero));
    }
  }
  return { limpo, erros };
}

function atualizar(atualizacoes) {
  const { limpo, erros } = validar(atualizacoes);
  if (erros.length) return { ok: false, erros };
  for (const [chave, valor] of Object.entries(limpo)) definir(chave, valor);
  return { ok: true, settings: lerTodas() };
}

function numerico(chave) {
  return Number(obter(chave));
}

module.exports = { PADROES, CHAVES_PERMITIDAS, lerTodas, obter, definir, atualizar, numerico };
