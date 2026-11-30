import { useCallback, useEffect, useState } from 'react';
import { api } from '../api.js';
import Modal from '../components/Modal.jsx';

const FORM_VAZIO = { id: null, nome: '', token: '', chatId: '' };

const ROTULO_STATUS = {
  ok: { texto: 'CONECTADO', classe: 'ok' },
  erro: { texto: 'ERRO', classe: 'erro' },
  nao_verificada: { texto: 'NÃO VERIFICADA', classe: 'neutro' },
};

export default function Connections({ notificar }) {
  const [conexoes, setConexoes] = useState([]);
  const [carregando, setCarregando] = useState(true);
  const [form, setForm] = useState(null);
  const [teste, setTeste] = useState(null);
  const [mensagemTeste, setMensagemTeste] = useState('Teste de conexão: envio automático funcionando ✅');
  const [erro, setErro] = useState('');
  const [ocupado, setOcupado] = useState(false);
  const [persistencia, setPersistencia] = useState(null);

  const carregar = useCallback(async () => {
    try {
      const resposta = await api.get('/connections');
      setConexoes(resposta.connections);
      try {
        const status = await api.get('/persistence');
        setPersistencia(status.persistencia);
      } catch {
        setPersistencia(null);
      }
    } catch (err) {
      notificar('erro', err.message);
    } finally {
      setCarregando(false);
    }
  }, [notificar]);

  useEffect(() => {
    carregar();
  }, [carregar]);

  async function salvar(evento) {
    evento.preventDefault();
    setErro('');
    setOcupado(true);
    try {
      const corpo = { nome: form.nome, chatId: form.chatId };
      if (form.token) corpo.token = form.token;
      const resposta = form.id
        ? await api.put(`/connections/${form.id}`, corpo)
        : await api.post('/connections', corpo);
      const verificacao = resposta.verificacao;
      if (verificacao && !verificacao.ok) {
        notificar('alerta', `Conexão salva, mas a verificação falhou: ${verificacao.erro}`);
      } else {
        notificar('ok', 'Conexão salva e verificada na API do Telegram.');
      }
      setForm(null);
      carregar();
    } catch (err) {
      setErro(err.message);
    } finally {
      setOcupado(false);
    }
  }

  async function testar(conexao) {
    setOcupado(true);
    try {
      const resposta = await api.post(`/connections/${conexao.id}/test`);
      notificar('ok', `Conexão válida: bot @${resposta.verificacao.botUsername || 'verificado'} no chat "${resposta.verificacao.chatTitle || conexao.chat_id}".`);
      carregar();
    } catch (err) {
      notificar('erro', err.message);
      carregar();
    } finally {
      setOcupado(false);
    }
  }

  async function enviarTeste(evento) {
    evento.preventDefault();
    setOcupado(true);
    setErro('');
    try {
      const resposta = await api.post(`/connections/${teste.id}/send-test`, { message: mensagemTeste });
      notificar('ok', `Mensagem de teste enviada (id ${resposta.messageId}).`);
      setTeste(null);
      carregar();
    } catch (err) {
      setErro(err.message);
    } finally {
      setOcupado(false);
    }
  }

  async function excluir(conexao) {
    if (!window.confirm(`Remover a conexão "${conexao.name}"? Os agendamentos que usam este grupo serão atualizados.`)) return;
    try {
      await api.del(`/connections/${conexao.id}`);
      notificar('ok', 'Conexão removida.');
      carregar();
    } catch (err) {
      notificar('erro', err.message);
    }
  }

  return (
    <div className="pilha">
      {persistencia && (
        <div className={`aviso-persistencia ${persistencia.modo === 'durable' ? 'ok' : 'atencao'}`}>
          <strong>
            {persistencia.modo === 'durable'
              ? 'Conexões salvas permanentemente'
              : 'Atenção: conexões em armazenamento temporário'}
          </strong>
          <p>
            {persistencia.modo === 'durable'
              ? `Bots, tokens e agendamentos estão gravados fora do contêiner (versão ${persistencia.versao}). Atualizar a página, reiniciar o servidor ou publicar uma nova versão não apaga nada.`
              : persistencia.dica ||
                'Estas conexões podem ser apagadas em uma nova publicação. Conecte um banco externo para torná-las permanentes.'}
          </p>
        </div>
      )}

      <section className="painel-bloco">
        <div className="bloco-topo">
          <div>
            <h2>Conexões Telegram</h2>
            <p className="texto-suave">
              Cada conexão combina um bot (token) com um grupo (chat_id). Os tokens ficam criptografados no servidor.
            </p>
          </div>
          <button
            type="button"
            className="botao primario"
            onClick={() => {
              setForm({ ...FORM_VAZIO });
              setErro('');
            }}
          >
            + Nova conexão
          </button>
        </div>

        {carregando ? (
          <div className="carregando">
            <div className="spinner" />
          </div>
        ) : conexoes.length === 0 ? (
          <p className="vazio">Nenhum bot conectado. Adicione o token do seu bot e o ID do grupo.</p>
        ) : (
          <div className="grade-cards">
            {conexoes.map((conexao) => {
              const info = ROTULO_STATUS[conexao.status] || ROTULO_STATUS.nao_verificada;
              return (
                <article key={conexao.id} className="cartao-conexao">
                  <div className="conexao-topo">
                    <div>
                      <h3>{conexao.name}</h3>
                      <span className="texto-suave">
                        {conexao.bot_username ? `@${conexao.bot_username}` : 'bot não verificado'}
                      </span>
                    </div>
                    <span className={`selo ${info.classe}`}>{info.texto}</span>
                  </div>
                  <dl className="conexao-dados">
                    <div>
                      <dt>Grupo / chat</dt>
                      <dd>{conexao.chat_title || '—'}</dd>
                    </div>
                    <div>
                      <dt>chat_id</dt>
                      <dd>
                        <code>{conexao.chat_id}</code>
                      </dd>
                    </div>
                    <div>
                      <dt>Token</dt>
                      <dd>{conexao.token_mascarado}</dd>
                    </div>
                    <div>
                      <dt>Última verificação</dt>
                      <dd>
                        {conexao.last_check_at ? new Date(conexao.last_check_at).toLocaleString('pt-BR') : 'nunca'}
                      </dd>
                    </div>
                  </dl>
                  {conexao.last_error && <p className="form-erro">{conexao.last_error}</p>}
                  <div className="conexao-acoes">
                    <button type="button" className="botao pequeno" onClick={() => testar(conexao)} disabled={ocupado}>
                      Testar conexão
                    </button>
                    <button
                      type="button"
                      className="botao pequeno"
                      onClick={() => {
                        setTeste(conexao);
                        setErro('');
                      }}
                    >
                      Enviar teste
                    </button>
                    <button
                      type="button"
                      className="botao pequeno"
                      onClick={() => {
                        setForm({ id: conexao.id, nome: conexao.name, token: '', chatId: conexao.chat_id });
                        setErro('');
                      }}
                    >
                      Editar
                    </button>
                    <button type="button" className="botao pequeno perigo" onClick={() => excluir(conexao)}>
                      Excluir
                    </button>
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </section>

      <section className="painel-bloco">
        <div className="bloco-topo">
          <h2>Como conectar</h2>
        </div>
        <ol className="passos">
          <li>
            No Telegram, fale com <strong>@BotFather</strong>, envie <code>/newbot</code> e copie o token gerado.
          </li>
          <li>Adicione o bot ao grupo e dê permissão de enviar mensagens (desative o modo privacidade se necessário).</li>
          <li>
            Envie qualquer mensagem no grupo e descubra o <code>chat_id</code> em{' '}
            <code>https://api.telegram.org/bot&lt;TOKEN&gt;/getUpdates</code> (grupos começam com <code>-100</code>).
          </li>
          <li>Cadastre aqui: o sistema valida o token com <code>getMe</code> e o chat com <code>getChat</code> antes de salvar.</li>
        </ol>
      </section>

      {form && (
        <Modal
          titulo={form.id ? 'Editar conexão' : 'Nova conexão'}
          subtitulo="O token é validado na API oficial e gravado criptografado."
          onFechar={() => setForm(null)}
          rodape={
            <>
              <button type="button" className="botao secundario" onClick={() => setForm(null)}>
                Cancelar
              </button>
              <button type="submit" form="form-conexao" className="botao primario" disabled={ocupado}>
                {ocupado ? 'Verificando…' : 'Salvar conexão'}
              </button>
            </>
          }
        >
          <form id="form-conexao" className="formulario" onSubmit={salvar}>
            <label className="campo">
              <span>Nome da conexão</span>
              <input
                type="text"
                value={form.nome}
                onChange={(e) => setForm({ ...form, nome: e.target.value })}
                placeholder="Grupo VIP"
                maxLength={120}
                required
              />
            </label>
            <label className="campo">
              <span>Token do bot</span>
              <input
                type="password"
                value={form.token}
                onChange={(e) => setForm({ ...form, token: e.target.value })}
                placeholder={form.id ? 'Deixe vazio para manter o token atual' : '123456789:AAH...'}
                autoComplete="off"
                required={!form.id}
              />
              <small className="form-ajuda">Nunca é devolvido ao navegador depois de salvo.</small>
            </label>
            <label className="campo">
              <span>ID do grupo ou chat</span>
              <input
                type="text"
                value={form.chatId}
                onChange={(e) => setForm({ ...form, chatId: e.target.value })}
                placeholder="-1001234567890 ou @meucanal"
                required
              />
            </label>
            {erro && <p className="form-erro">{erro}</p>}
          </form>
        </Modal>
      )}

      {teste && (
        <Modal
          titulo={`Enviar teste · ${teste.name}`}
          subtitulo={`Destino: ${teste.chat_title || teste.chat_id}`}
          onFechar={() => setTeste(null)}
          rodape={
            <>
              <button type="button" className="botao secundario" onClick={() => setTeste(null)}>
                Cancelar
              </button>
              <button type="submit" form="form-teste" className="botao primario" disabled={ocupado}>
                {ocupado ? 'Enviando…' : 'Enviar mensagem'}
              </button>
            </>
          }
        >
          <form id="form-teste" className="formulario" onSubmit={enviarTeste}>
            <label className="campo">
              <span>Mensagem de teste</span>
              <textarea
                rows={3}
                value={mensagemTeste}
                onChange={(e) => setMensagemTeste(e.target.value)}
                maxLength={4000}
                required
              />
              <small className="form-ajuda">Enviada em negrito via API oficial do Telegram.</small>
            </label>
            {erro && <p className="form-erro">{erro}</p>}
          </form>
        </Modal>
      )}
    </div>
  );
}
