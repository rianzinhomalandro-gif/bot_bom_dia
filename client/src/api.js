const BASE = '/api';

/**
 * Tempo máximo de espera por resposta do próprio servidor.
 * Envios ao Telegram têm limite interno de 8s, então 30s cobrem o pior caso
 * sem deixar o botão travado indefinidamente.
 */
const TIMEOUT_MS = 30000;

async function requisicao(caminho, opcoes = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  let resposta;
  let bruto = '';

  try {
    resposta = await fetch(`${BASE}${caminho}`, {
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      signal: controller.signal,
      ...opcoes,
    });
    bruto = await resposta.text();
  } catch (err) {
    const abortado = err && err.name === 'AbortError';
    const erro = new Error(
      abortado
        ? 'O servidor demorou demais para responder. Verifique sua conexão e tente novamente.'
        : 'Não foi possível falar com o servidor. Verifique sua conexão e tente novamente.'
    );
    erro.status = 0;
    erro.causa = err;
    throw erro;
  } finally {
    clearTimeout(timer);
  }

  let dados = null;
  try {
    dados = bruto ? JSON.parse(bruto) : {};
  } catch {
    // Resposta não-JSON normalmente vem do proxy (timeout/erro de infraestrutura).
    // Mostramos o status e um trecho real em vez de uma frase genérica.
    const trecho = String(bruto || '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 160);
    const erro = new Error(
      `O servidor respondeu ${resposta.status} sem JSON${trecho ? `: ${trecho}` : ' (resposta vazia)'}.`
    );
    erro.status = resposta.status;
    erro.corpo = bruto.slice(0, 500);
    throw erro;
  }

  if (!resposta.ok || dados.ok === false) {
    // Prioriza o erro real da operação (inclusive o da verificação no Telegram).
    const mensagem =
      dados.erro ||
      (dados.verificacao && dados.verificacao.erro) ||
      (dados.resultados && dados.resultados.find((r) => r && r.erro) || {}).erro ||
      (resposta.status === 401
        ? 'Sessão expirada. Entre novamente com a senha do painel.'
        : `A operação falhou (HTTP ${resposta.status}).`);
    const erro = new Error(mensagem);
    erro.status = resposta.status;
    erro.dados = dados;
    throw erro;
  }

  return dados;
}

export const api = {
  get: (caminho) => requisicao(caminho),
  post: (caminho, corpo) => requisicao(caminho, { method: 'POST', body: JSON.stringify(corpo || {}) }),
  put: (caminho, corpo) => requisicao(caminho, { method: 'PUT', body: JSON.stringify(corpo || {}) }),
  del: (caminho) => requisicao(caminho, { method: 'DELETE' }),
};

export const DIAS_SEMANA = [
  { valor: 0, curto: 'Dom', nome: 'Domingo' },
  { valor: 1, curto: 'Seg', nome: 'Segunda' },
  { valor: 2, curto: 'Ter', nome: 'Terça' },
  { valor: 3, curto: 'Qua', nome: 'Quarta' },
  { valor: 4, curto: 'Qui', nome: 'Quinta' },
  { valor: 5, curto: 'Sex', nome: 'Sexta' },
  { valor: 6, curto: 'Sáb', nome: 'Sábado' },
];

export const STATUS_INFO = {
  enviada: { rotulo: 'ENVIADA', classe: 'ok' },
  pendente: { rotulo: 'PENDENTE', classe: 'neutro' },
  enviando: { rotulo: 'ENVIANDO', classe: 'info' },
  tentando_novamente: { rotulo: 'TENTANDO NOVAMENTE', classe: 'alerta' },
  erro: { rotulo: 'ERRO', classe: 'erro' },
};

export function descreverDias(dias) {
  if (!Array.isArray(dias) || dias.length === 0) return 'Todos os dias';
  if (dias.length === 7) return 'Todos os dias';
  const ordenados = [...dias].sort((a, b) => a - b);
  const uteis = [1, 2, 3, 4, 5];
  if (ordenados.length === 5 && uteis.every((d) => ordenados.includes(d))) return 'Segunda a sexta';
  if (ordenados.length === 2 && ordenados.includes(0) && ordenados.includes(6)) return 'Sábado e domingo';
  return ordenados.map((d) => DIAS_SEMANA[d].curto).join(', ');
}
