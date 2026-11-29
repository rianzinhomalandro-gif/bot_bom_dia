import { useCallback, useEffect, useState } from 'react';
import { api, descreverDias, DIAS_SEMANA, STATUS_INFO } from '../api.js';
import Modal from '../components/Modal.jsx';

const FORM_VAZIO = {
  id: null,
  name: '',
  message: '',
  time: '07:00',
  connection_ids: [],
  days: [0, 1, 2, 3, 4, 5, 6],
  bold: true,
  active: true,
  timezone: '',
};

const HORARIOS_SUGERIDOS = ['06:00', '07:00', '07:30', '08:00', '12:00', '18:00', '20:52'];

export default function Schedules({ notificar }) {
  const [agendamentos, setAgendamentos] = useState([]);
  const [conexoes, setConexoes] = useState([]);
  const [carregando, setCarregando] = useState(true);
  const [modal, setModal] = useState(null);
  const [form, setForm] = useState(FORM_VAZIO);
  const [erro, setErro] = useState('');
  const [salvando, setSalvando] = useState(false);

  const carregar = useCallback(async () => {
    try {
      const [lista, conexoesResp] = await Promise.all([api.get('/schedules'), api.get('/connections')]);
      setAgendamentos(lista.schedules);
      setConexoes(conexoesResp.connections);
    } catch (err) {
      notificar('erro', err.message);
    } finally {
      setCarregando(false);
    }
  }, [notificar]);

  useEffect(() => {
    carregar();
  }, [carregar]);

  function abrirNovo() {
    setForm({ ...FORM_VAZIO, connection_ids: conexoes.map((c) => c.id) });
    setErro('');
    setModal('novo');
  }

  function abrirEdicao(agendamento) {
    setForm({
      id: agendamento.id,
      name: agendamento.name,
      message: agendamento.message,
      time: agendamento.time,
      connection_ids: agendamento.connection_ids,
      days: agendamento.days,
      bold: agendamento.bold,
      active: agendamento.active,
      timezone: agendamento.timezone || '',
    });
    setErro('');
    setModal('editar');
  }

  function alternarConexao(id) {
    setForm((atual) => ({
      ...atual,
      connection_ids: atual.connection_ids.includes(id)
        ? atual.connection_ids.filter((valor) => valor !== id)
        : [...atual.connection_ids, id],
    }));
  }

  function alternarDia(dia) {
    setForm((atual) => ({
      ...atual,
      days: atual.days.includes(dia) ? atual.days.filter((valor) => valor !== dia) : [...atual.days, dia].sort(),
    }));
  }

  async function salvar(evento) {
    evento.preventDefault();
    setErro('');
    setSalvando(true);
    const corpo = {
      name: form.name,
      message: form.message,
      time: form.time,
      connection_ids: form.connection_ids,
      days: form.days,
      bold: form.bold,
      active: form.active,
      timezone: form.timezone,
    };
    try {
      if (form.id) {
        await api.put(`/schedules/${form.id}`, corpo);
        notificar('ok', 'Agendamento atualizado.');
      } else {
        await api.post('/schedules', corpo);
        notificar('ok', 'Agendamento criado e ativo no servidor.');
      }
      setModal(null);
      carregar();
    } catch (err) {
      setErro(err.message);
    } finally {
      setSalvando(false);
    }
  }

  async function alternarAtivo(agendamento) {
    try {
      await api.post(`/schedules/${agendamento.id}/toggle`, { active: !agendamento.active });
      notificar('ok', agendamento.active ? 'Agendamento desativado.' : 'Agendamento ativado.');
      carregar();
    } catch (err) {
      notificar('erro', err.message);
    }
  }

  async function excluir(agendamento) {
    if (!window.confirm(`Excluir o agendamento "${agendamento.name}"? O histórico de envios é mantido.`)) return;
    try {
      await api.del(`/schedules/${agendamento.id}`);
      notificar('ok', 'Agendamento excluído.');
      carregar();
    } catch (err) {
      notificar('erro', err.message);
    }
  }

  async function enviarAgora(agendamento) {
    if (!window.confirm(`Enviar agora "${agendamento.name}" para ${agendamento.conexoes.length} grupo(s)?`)) return;
    try {
      const resposta = await api.post(`/schedules/${agendamento.id}/enviar-agora`);
      const falhas = resposta.resultados.filter((r) => !r.ok);
      if (falhas.length) {
        notificar('alerta', `Enviado com falhas: ${falhas.map((f) => `${f.conexao} (${f.erro})`).join(', ')}`);
      } else {
        notificar('ok', 'Mensagem enviada com sucesso.');
      }
      carregar();
    } catch (err) {
      notificar('erro', err.message);
    }
  }

  return (
    <div className="pilha">
      <section className="painel-bloco">
        <div className="bloco-topo">
          <div>
            <h2>Agendamentos</h2>
            <p className="texto-suave">
              Cada agendamento é independente, roda no servidor e repete nos dias escolhidos.
            </p>
          </div>
          <button type="button" className="botao primario" onClick={abrirNovo} disabled={conexoes.length === 0}>
            + Novo agendamento
          </button>
        </div>

        {conexoes.length === 0 && (
          <p className="aviso">Cadastre uma conexão Telegram antes de criar agendamentos.</p>
        )}

        {carregando ? (
          <div className="carregando">
            <div className="spinner" />
          </div>
        ) : agendamentos.length === 0 ? (
          <p className="vazio">Nenhum agendamento criado ainda.</p>
        ) : (
          <div className="lista-agendamentos">
            {agendamentos.map((agendamento) => (
              <article key={agendamento.id} className={`agendamento ${agendamento.active ? '' : 'inativo'}`}>
                <div className="agendamento-hora">
                  <strong>{agendamento.time}</strong>
                  <span>{descreverDias(agendamento.days)}</span>
                </div>
                <div className="agendamento-corpo">
                  <div className="agendamento-titulo">
                    <h3>{agendamento.name}</h3>
                    <span className={`selo ${agendamento.active ? 'ok' : 'neutro'}`}>
                      {agendamento.active ? 'ATIVO' : 'DESATIVADO'}
                    </span>
                    {agendamento.bold && <span className="selo info">NEGRITO</span>}
                  </div>
                  <p className="agendamento-mensagem">{agendamento.message}</p>
                  <div className="agendamento-meta">
                    <span>
                      Grupos:{' '}
                      {agendamento.conexoes.length
                        ? agendamento.conexoes.map((c) => c.chat_title || c.name).join(', ')
                        : 'nenhum'}
                    </span>
                    {agendamento.proximoEnvioLocal && <span>Próximo envio: {agendamento.proximoEnvioLocal}</span>}
                    <span>Fuso: {agendamento.timezoneEfetivo}</span>
                  </div>
                </div>
                <div className="agendamento-acoes">
                  <button type="button" className="botao pequeno" onClick={() => alternarAtivo(agendamento)}>
                    {agendamento.active ? 'Desativar' : 'Ativar'}
                  </button>
                  <button type="button" className="botao pequeno" onClick={() => abrirEdicao(agendamento)}>
                    Editar
                  </button>
                  <button type="button" className="botao pequeno" onClick={() => enviarAgora(agendamento)}>
                    Enviar agora
                  </button>
                  <button type="button" className="botao pequeno perigo" onClick={() => excluir(agendamento)}>
                    Excluir
                  </button>
                </div>
              </article>
            ))}
          </div>
        )}
      </section>

      {modal && (
        <Modal
          titulo={form.id ? 'Editar agendamento' : 'Novo agendamento'}
          subtitulo="O envio acontece no servidor, mesmo com o site fechado."
          onFechar={() => setModal(null)}
          rodape={
            <>
              <button type="button" className="botao secundario" onClick={() => setModal(null)}>
                Cancelar
              </button>
              <button type="submit" form="form-agendamento" className="botao primario" disabled={salvando}>
                {salvando ? 'Salvando…' : 'Salvar agendamento'}
              </button>
            </>
          }
        >
          <form id="form-agendamento" className="formulario" onSubmit={salvar}>
            <label className="campo">
              <span>Nome do agendamento</span>
              <input
                type="text"
                value={form.name}
                onChange={(e) => setForm({ ...form, name: e.target.value })}
                placeholder="Bom dia família"
                maxLength={120}
                required
              />
            </label>

            <label className="campo">
              <span>Mensagem</span>
              <textarea
                value={form.message}
                onChange={(e) => setForm({ ...form, message: e.target.value })}
                rows={4}
                maxLength={4000}
                placeholder="Bom dia Família que hoje seja mais um dia abençoado ✅️"
                required
              />
              <small className="form-ajuda">{form.message.length}/4000 caracteres · emojis e acentos preservados</small>
            </label>

            <div className="grade-2">
              <label className="campo">
                <span>Horário de envio</span>
                <input
                  type="time"
                  value={form.time}
                  onChange={(e) => setForm({ ...form, time: e.target.value })}
                  required
                />
                <div className="chips">
                  {HORARIOS_SUGERIDOS.map((horario) => (
                    <button
                      key={horario}
                      type="button"
                      className={`chip ${form.time === horario ? 'ativo' : ''}`}
                      onClick={() => setForm({ ...form, time: horario })}
                    >
                      {horario}
                    </button>
                  ))}
                </div>
              </label>

              <div className="campo">
                <span>Dias da semana</span>
                <div className="chips">
                  {DIAS_SEMANA.map((dia) => (
                    <button
                      key={dia.valor}
                      type="button"
                      className={`chip ${form.days.includes(dia.valor) ? 'ativo' : ''}`}
                      onClick={() => alternarDia(dia.valor)}
                    >
                      {dia.curto}
                    </button>
                  ))}
                </div>
                <small className="form-ajuda">{descreverDias(form.days)}</small>
              </div>
            </div>

            <div className="campo">
              <span>Grupos de destino</span>
              {conexoes.length === 0 ? (
                <small className="form-ajuda">Nenhuma conexão cadastrada.</small>
              ) : (
                <div className="lista-checkbox">
                  {conexoes.map((conexao) => (
                    <label key={conexao.id} className="checkbox-linha">
                      <input
                        type="checkbox"
                        checked={form.connection_ids.includes(conexao.id)}
                        onChange={() => alternarConexao(conexao.id)}
                      />
                      <span>
                        <strong>{conexao.name}</strong>
                        <small>
                          {conexao.chat_title || conexao.chat_id} ·{' '}
                          {conexao.status === 'ok' ? 'verificado' : conexao.status}
                        </small>
                      </span>
                    </label>
                  ))}
                </div>
              )}
            </div>

            <div className="grade-2">
              <label className="campo">
                <span>Fuso horário do agendamento</span>
                <input
                  type="text"
                  value={form.timezone}
                  onChange={(e) => setForm({ ...form, timezone: e.target.value })}
                  placeholder="Vazio = usar o fuso padrão (America/Bahia)"
                />
              </label>
              <div className="campo">
                <span>Opções</span>
                <label className="checkbox-linha compacto">
                  <input
                    type="checkbox"
                    checked={form.bold}
                    onChange={(e) => setForm({ ...form, bold: e.target.checked })}
                  />
                  <span>Enviar em negrito</span>
                </label>
                <label className="checkbox-linha compacto">
                  <input
                    type="checkbox"
                    checked={form.active}
                    onChange={(e) => setForm({ ...form, active: e.target.checked })}
                  />
                  <span>Agendamento ativo</span>
                </label>
              </div>
            </div>

            {erro && <p className="form-erro">{erro}</p>}
          </form>
        </Modal>
      )}
    </div>
  );
}
