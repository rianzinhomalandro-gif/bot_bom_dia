import { STATUS_INFO } from '../api.js';

function Cartao({ rotulo, valor, nota, destaque }) {
  return (
    <div className={`cartao ${destaque ? 'destaque' : ''}`}>
      <span className="cartao-rotulo">{rotulo}</span>
      <strong className="cartao-valor">{valor}</strong>
      {nota && <span className="cartao-nota">{nota}</span>}
    </div>
  );
}

export default function Dashboard({ dados }) {
  if (!dados) {
    return (
      <div className="carregando">
        <div className="spinner" />
        <p>Lendo o estado da automação…</p>
      </div>
    );
  }

  const m = dados.metricas;
  const proximo = dados.proximosEnvios[0];
  const worker = dados.worker || {};

  return (
    <div className="pilha">
      <section className="cartoes">
        <Cartao
          rotulo="Mensagens programadas"
          valor={m.totalAgendamentos}
          nota={`${m.agendamentosAtivos} ativas`}
        />
        <Cartao rotulo="Grupos conectados" valor={m.totalConexoes} nota={`${m.conexoesOk} verificados`} />
        <Cartao rotulo="Enviadas hoje" valor={m.enviadasHoje} nota={`${m.totalEnviadas} no total`} />
        <Cartao
          rotulo="Próximo envio"
          valor={proximo ? proximo.horario : '—'}
          nota={proximo ? `${proximo.nome} · ${proximo.proximoEnvioLocal}` : 'Nenhum agendamento ativo'}
          destaque
        />
        <Cartao
          rotulo="Status da automação"
          valor={dados.automacaoAtiva ? 'Ativa' : 'Pausada'}
          nota={worker.ativo ? 'Agendador do servidor respondendo' : 'Aguardando heartbeat do agendador'}
        />
      </section>

      <section className="painel-bloco">
        <div className="bloco-topo">
          <h2>Monitor do agendador</h2>
          <span className={`selo ${worker.ativo ? 'ok' : 'alerta'}`}>
            {worker.ativo ? 'Em execução' : 'Sem heartbeat recente'}
          </span>
        </div>
        <div className="monitor">
          <div className="monitor-item">
            <span>Última verificação</span>
            <strong>
              {worker.ultimoTickEm ? new Date(worker.ultimoTickEm).toLocaleTimeString('pt-BR') : '—'}
            </strong>
          </div>
          <div className="monitor-item">
            <span>Ciclos executados</span>
            <strong>{worker.ticks ?? 0}</strong>
          </div>
          <div className="monitor-item">
            <span>Intervalo</span>
            <strong>{Math.round((worker.intervaloMs || 15000) / 1000)}s</strong>
          </div>
          <div className="monitor-item">
            <span>Na fila</span>
            <strong>{m.naFila}</strong>
          </div>
          <div className="monitor-item">
            <span>Em retentativa</span>
            <strong>{m.emRetentativa}</strong>
          </div>
          <div className="monitor-item">
            <span>Erros hoje</span>
            <strong>{m.errosHoje}</strong>
          </div>
          <div className="monitor-item">
            <span>Fuso horário</span>
            <strong>{dados.timezone}</strong>
          </div>
          <div className="monitor-item">
            <span>Cron externo</span>
            <strong>{dados.cronExternoConfigurado ? 'Configurado' : 'Não configurado'}</strong>
          </div>
        </div>
        {worker.ultimoErro && <p className="form-erro">Último erro do agendador: {worker.ultimoErro}</p>}
      </section>

      <div className="grade-2">
        <section className="painel-bloco">
          <div className="bloco-topo">
            <h2>Próximos envios</h2>
            <span className="texto-suave">Horário local · {dados.timezone}</span>
          </div>
          {dados.proximosEnvios.length === 0 ? (
            <p className="vazio">Nenhum agendamento ativo. Crie um agendamento para começar.</p>
          ) : (
            <ul className="lista-proximos">
              {dados.proximosEnvios.map((item) => (
                <li key={item.scheduleId}>
                  <div className="proximo-hora">{item.horario}</div>
                  <div className="proximo-info">
                    <strong>{item.nome}</strong>
                    <span>{item.mensagem}</span>
                    <small>
                      {item.conexoes} grupo(s) · {item.proximoEnvioLocal}
                    </small>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </section>

        <section className="painel-bloco">
          <div className="bloco-topo">
            <h2>Últimas execuções</h2>
          </div>
          {dados.ultimasExecucoes.length === 0 ? (
            <p className="vazio">Nenhum envio registrado ainda.</p>
          ) : (
            <ul className="lista-execucoes">
              {dados.ultimasExecucoes.map((execucao) => {
                const info = STATUS_INFO[execucao.status] || { rotulo: execucao.status, classe: 'neutro' };
                return (
                  <li key={execucao.id}>
                    <span className={`selo ${info.classe}`}>{info.rotulo}</span>
                    <div>
                      <strong>{execucao.schedule_name || 'Envio'}</strong>
                      <span>{execucao.connection_name || execucao.chat_id}</span>
                    </div>
                    <small>
                      {execucao.sent_at
                        ? new Date(execucao.sent_at).toLocaleString('pt-BR')
                        : new Date(execucao.scheduled_at).toLocaleString('pt-BR')}
                    </small>
                  </li>
                );
              })}
            </ul>
          )}
        </section>
      </div>
    </div>
  );
}
