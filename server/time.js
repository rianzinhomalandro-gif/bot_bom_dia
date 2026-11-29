'use strict';

/** Utilitários de data/hora com fuso horário (sem dependências externas). */

const formatadores = new Map();

function formatador(tz) {
  if (!formatadores.has(tz)) {
    formatadores.set(
      tz,
      new Intl.DateTimeFormat('en-US', {
        timeZone: tz,
        hourCycle: 'h23',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
      })
    );
  }
  return formatadores.get(tz);
}

function fusoValido(tz) {
  if (typeof tz !== 'string' || !tz.trim()) return false;
  try {
    formatador(tz.trim());
    return true;
  } catch {
    return false;
  }
}

/** Partes da data/hora no fuso informado. */
function partesLocais(data, tz) {
  const mapa = {};
  for (const parte of formatador(tz).formatToParts(data)) {
    if (parte.type !== 'literal') mapa[parte.type] = parte.value;
  }
  const ano = Number(mapa.year);
  const mes = Number(mapa.month);
  const dia = Number(mapa.day);
  const hora = Number(mapa.hour) % 24;
  const minuto = Number(mapa.minute);
  const segundo = Number(mapa.second);
  const diaSemana = new Date(Date.UTC(ano, mes - 1, dia)).getUTCDay();
  const chaveData = `${ano}-${String(mes).padStart(2, '0')}-${String(dia).padStart(2, '0')}`;
  return {
    ano,
    mes,
    dia,
    hora,
    minuto,
    segundo,
    diaSemana,
    chaveData,
    minutosDoDia: hora * 60 + minuto,
  };
}

function offsetMinutos(data, tz) {
  const p = partesLocais(data, tz);
  const comoUtc = Date.UTC(p.ano, p.mes - 1, p.dia, p.hora, p.minuto, p.segundo);
  return Math.round((comoUtc - data.getTime()) / 60000);
}

/** Converte uma data/hora local (no fuso) para o instante UTC correspondente. */
function localParaUtc(ano, mes, dia, hora, minuto, tz) {
  const palpite = Date.UTC(ano, mes - 1, dia, hora, minuto, 0);
  const offset1 = offsetMinutos(new Date(palpite), tz);
  let instante = palpite - offset1 * 60000;
  const offset2 = offsetMinutos(new Date(instante), tz);
  if (offset2 !== offset1) instante = palpite - offset2 * 60000;
  return new Date(instante);
}

function proximaOcorrencia({ hora, minuto, dias, tz }, referencia = new Date()) {
  const base = partesLocais(referencia, tz);
  for (let i = 0; i <= 8; i += 1) {
    const alvo = new Date(Date.UTC(base.ano, base.mes - 1, base.dia + i));
    const diaSemana = alvo.getUTCDay();
    if (Array.isArray(dias) && dias.length && !dias.includes(diaSemana)) continue;
    const instante = localParaUtc(
      alvo.getUTCFullYear(),
      alvo.getUTCMonth() + 1,
      alvo.getUTCDate(),
      hora,
      minuto,
      tz
    );
    if (instante.getTime() > referencia.getTime()) return instante;
  }
  return null;
}

function formatarNoFuso(data, tz) {
  const p = partesLocais(data, tz);
  const dd = String(p.dia).padStart(2, '0');
  const mm = String(p.mes).padStart(2, '0');
  const hh = String(p.hora).padStart(2, '0');
  const mi = String(p.minuto).padStart(2, '0');
  return `${dd}/${mm}/${p.ano} ${hh}:${mi}`;
}

module.exports = {
  fusoValido,
  partesLocais,
  offsetMinutos,
  localParaUtc,
  proximaOcorrencia,
  formatarNoFuso,
};
