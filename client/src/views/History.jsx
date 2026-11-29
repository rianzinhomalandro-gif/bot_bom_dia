import { useCallback, useEffect, useState } from 'react';
import { api, STATUS_INFO } from '../api.js';

const FILTROS = [
  { valor: '', rotulo: 'Todos os status' },
  { valor: 'enviada', rotulo: 'Enviada' },
  { valor: 'pendente', rotulo: 'Pendente' },
  { valor: 'tentando_novamente', rotulo: 'Tentando novamente' },
  { valor: 'erro', rotulo: 'Erro' },
];

export default function History({ notificar }) {
  const [dados, setDados] = useState({ runs: [], total: 0, page: 1, limit: 25, timezone: 'America/Bahia' });
  const [status, setStatus] = useState('');
  const [pagina, setPagina] = useState(1);
  const [carregando, setCarregando] = useState(true);

  const carregar = useCallback(async () => {
    setCarregando(true);
    try {
      const parametros = new URLSearchParams({ page: String(pagina), limit: '25' });
      if (status) parametros.set('status', status);
      const resposta = await api.get(`/history?${parametros.toString()}`);
      setDados(resposta);
    } catch (err) {
      notificar('erro', err.message);
    } finally {
      setCarregando(false);
    }
  }, [pagina, status, notificar]);

  useEffect(() => {
    carregar();
  }, [carregar]);

  async function reprocessar(execucao) {
    try {
      await api.post(`/history/${execucao.id}/retry`);
      notificar('ok', 'Envio reprocessado pelo agendador.');
      carregar();
    } catch (err) {
      notificar('erro', err.message);
    }
  }

  const totalPaginas = Math.max(1, Math.ceil(dados.total / dados.limit));

  return (
    <div className="pilha">
      <section className="painel-bloco">
        <div className="bloco-topo">
          <div>
            <h2>Histórico de envios</h2>
            <p className="texto-suave">
              {dados.total} registro(s) · horários em {dados.timezone} · resposta da API registrada
            </p>
          </div>
          <div className="barra-filtros">
            <select
              value={status}
              onChange={(e) => {
                setStatus(e.target.value);
                setPagina(1);
              }}
            >
              {FILTROS.map((filtro) => (
                <option key={filtro.valor} value={filtro.valor}>
                  {filtro.rotulo}
                </option>
              ))}
            </select>
            <button type="button" className="botao secundario" onClick={carregar}>
              Atualizar
            </button>
          </div>
        </div>

        {carregando ? (
          <div className="carregando">
            <div className="spinner" />
          </div>
        ) : dados.runs.length === 0 ? (
          <p className="vazio">Nenhum envio registrado para este filtro.</p>
        ) : (
          <div className="tabela-wrap">
            <table className="tabela">
              <thead>
                <tr>
                  <th>Status</th>
                  <th>Agendamento</th>
                  <th>Grupo</th>
                  <th>Mensagem</th>
                  <th>Agendado para</th>
                  <th>Enviado em</th>
                  <th>Tent.</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {dados.runs.map((execucao) => {
                  const info = STATUS_INFO[execucao.status] || { rotulo: execucao.status, classe: 'neutro' };
                  return (
                    <tr key={execucao.id}>
                      <td>
                        <span className={`selo ${info.classe}`}>{info.rotulo}</span>
                      </td>
                      <td>{execucao.schedule_name || '—'}</td>
                      <td>
                        <strong>{execucao.connection_name || '—'}</strong>
                        <br />
                        <small>{execucao.chat_id}</small>
                      </td>
                      <td className="celula-mensagem">
                        <span title={execucao.message}>{execucao.message}</span>
                        {execucao.error && <small className="texto-erro">{execucao.error}</small>}
                        {execucao.api_response && (
                          <details>
                            <summary>Resposta da API</summary>
                            <pre>{execucao.api_response}</pre>
                          </details>
                        )}
                      </td>
                      <td>{execucao.agendadoParaLocal || '—'}</td>
                      <td>{execucao.enviadoEmLocal || '—'}</td>
                      <td>{execucao.attempts}</td>
                      <td>
                        {execucao.status === 'erro' && (
                          <button type="button" className="botao pequeno" onClick={() => reprocessar(execucao)}>
                            Reprocessar
                          </button>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}

        <div className="paginacao">
          <button
            type="button"
            className="botao pequeno"
            disabled={pagina <= 1}
            onClick={() => setPagina((p) => Math.max(1, p - 1))}
          >
            ← Anterior
          </button>
          <span className="texto-suave">
            Página {dados.page} de {totalPaginas}
          </span>
          <button
            type="button"
            className="botao pequeno"
            disabled={pagina >= totalPaginas}
            onClick={() => setPagina((p) => p + 1)}
          >
            Próxima →
          </button>
        </div>
      </section>
    </div>
  );
}
