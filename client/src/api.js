const BASE = '/api';

async function requisicao(caminho, opcoes = {}) {
  const resposta = await fetch(`${BASE}${caminho}`, {
    credentials: 'same-origin',
    headers: { 'content-type': 'application/json' },
    ...opcoes,
  });
  let dados = null;
  try {
    dados = await resposta.json();
  } catch {
    dados = { ok: false, erro: 'Resposta inválida do servidor.' };
  }
  if (!resposta.ok || dados.ok === false) {
    const erro = new Error(dados.erro || `Falha na requisição (${resposta.status})`);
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
