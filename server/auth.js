'use strict';

/**
 * Controle de acesso.
 *
 * Se APP_PASSWORD estiver definido nas variáveis de ambiente, o painel exige
 * login (sessão em cookie HttpOnly, SameSite=Lax, validade de 12h). Sem a
 * variável, o painel fica acessível apenas para quem alcança o servidor e a
 * interface exibe um aviso de segurança recomendando configurá-la.
 */

const crypto = require('node:crypto');

const COOKIE = 'automacao_sessao';
const TTL_MS = 12 * 60 * 60 * 1000;
const MAX_TENTATIVAS = 10;
const JANELA_TENTATIVAS_MS = 10 * 60 * 1000;

const sessoes = new Map();
const tentativas = new Map();

function senhaConfigurada() {
  return Boolean(String(process.env.APP_PASSWORD || '').trim());
}

function compararSeguro(a, b) {
  const bufA = Buffer.from(String(a));
  const bufB = Buffer.from(String(b));
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function lerCookies(req) {
  const bruto = req.headers.cookie || '';
  const mapa = {};
  for (const parte of bruto.split(';')) {
    const idx = parte.indexOf('=');
    if (idx === -1) continue;
    mapa[parte.slice(0, idx).trim()] = decodeURIComponent(parte.slice(idx + 1).trim());
  }
  return mapa;
}

function limparExpiradas() {
  const agora = Date.now();
  for (const [token, expiraEm] of sessoes) {
    if (expiraEm < agora) sessoes.delete(token);
  }
}

function criarSessao() {
  limparExpiradas();
  const token = crypto.randomBytes(32).toString('hex');
  sessoes.set(token, Date.now() + TTL_MS);
  return token;
}

function sessaoValida(token) {
  if (!token) return false;
  const expiraEm = sessoes.get(token);
  if (!expiraEm) return false;
  if (expiraEm < Date.now()) {
    sessoes.delete(token);
    return false;
  }
  return true;
}

function ipDe(req) {
  return req.ip || (req.socket && req.socket.remoteAddress) || 'desconhecido';
}

function bloqueado(ip) {
  const registro = tentativas.get(ip);
  if (!registro) return false;
  if (Date.now() > registro.resetAt) {
    tentativas.delete(ip);
    return false;
  }
  return registro.contagem >= MAX_TENTATIVAS;
}

function registrarTentativa(ip, sucesso) {
  if (sucesso) {
    tentativas.delete(ip);
    return;
  }
  const registro = tentativas.get(ip) || { contagem: 0, resetAt: Date.now() + JANELA_TENTATIVAS_MS };
  registro.contagem += 1;
  tentativas.set(ip, registro);
}

function login(req, res) {
  if (!senhaConfigurada()) {
    return res.json({ ok: true, aberto: true });
  }
  const ip = ipDe(req);
  if (bloqueado(ip)) {
    return res.status(429).json({ ok: false, erro: 'Muitas tentativas. Aguarde alguns minutos.' });
  }
  const senha = String((req.body && req.body.password) || '');
  const esperada = String(process.env.APP_PASSWORD || '').trim();
  if (!compararSeguro(senha, esperada)) {
    registrarTentativa(ip, false);
    return res.status(401).json({ ok: false, erro: 'Senha incorreta.' });
  }
  registrarTentativa(ip, true);
  const token = criarSessao();
  res.cookie(COOKIE, token, {
    httpOnly: true,
    sameSite: 'lax',
    secure: req.secure || req.headers['x-forwarded-proto'] === 'https',
    maxAge: TTL_MS,
    path: '/',
  });
  return res.json({ ok: true });
}

function logout(req, res) {
  const token = lerCookies(req)[COOKIE];
  if (token) sessoes.delete(token);
  res.clearCookie(COOKIE, { path: '/' });
  return res.json({ ok: true });
}

function sessao(req, res) {
  const token = lerCookies(req)[COOKIE];
  const autenticado = !senhaConfigurada() || sessaoValida(token);
  return res.json({
    ok: true,
    autenticado,
    protecaoAtiva: senhaConfigurada(),
  });
}

function exigirAutenticacao(req, res, next) {
  if (!senhaConfigurada()) {
    req.autenticado = true;
    return next();
  }
  const token = lerCookies(req)[COOKIE];
  if (sessaoValida(token)) {
    req.autenticado = true;
    return next();
  }
  return res.status(401).json({ ok: false, erro: 'Autenticação necessária.' });
}

module.exports = {
  COOKIE,
  senhaConfigurada,
  login,
  logout,
  sessao,
  exigirAutenticacao,
  sessaoValida,
  lerCookies,
};
