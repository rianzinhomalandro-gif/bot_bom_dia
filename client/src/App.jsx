import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from './api.js';
import Dashboard from './views/Dashboard.jsx';
import Schedules from './views/Schedules.jsx';
import Connections from './views/Connections.jsx';
import History from './views/History.jsx';
import Settings from './views/Settings.jsx';

const ABAS = [
  { id: 'painel', rotulo: 'Painel' },
  { id: 'agendamentos', rotulo: 'Agendamentos' },
  { id: 'conexoes', rotulo: 'Conexões' },
  { id: 'historico', rotulo: 'Histórico' },
  { id: 'configuracoes', rotulo: 'Configurações' },
];

function Icone({ nome }) {
  const caminhos = {
    painel: 'M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z',
    agendamentos: 'M12 7v5l3 2M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18z',
    conexoes: 'M10 13a5 5 0 0 0 7 0l2-2a5 5 0 0 0-7-7l-1 1M14 11a5 5 0 0 0-7 0l-2 2a5 5 0 0 0 7 7l1-1',
    historico: 'M4 6h16M4 12h16M4 18h10',
    configuracoes: 'M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM19.4 15a7.9 7.9 0 0 0 .1-1 7.9 7.9 0 0 0-.1-1l2-1.6-2-3.4-2.4 1a8 8 0 0 0-1.7-1L15 4h-4l-.3 2.6a8 8 0 0 0-1.7 1l-2.4-1-2 3.4L6.6 13a7.9 7.9 0 0 0 0 2l-2 1.6 2 3.4 2.4-1a8 8 0 0 0 1.7 1L11 23h4l.3-2.6a8 8 0 0 0 1.7-1l2.4 1 2-3.4z',
  };
  return (
    <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={caminhos[nome] || caminhos.painel} />
    </svg>
  );
}

export default function App() {
  const [aba, setAba] = useState('painel');
  const [sessao, setSessao] = useState({ carregando: true, autenticado: false, protecaoAtiva: false });
  const [senha, setSenha] = useState('');
  const [erroLogin, setErroLogin] = useState('');
  const [dados, setDados] = useState(null);
  const [toasts, setToasts] = useState([]);
  const [menuAberto, setMenuAberto] = useState(false);
  const timer = useRef(null);

  const notificar = useCallback((tipo, mensagem) => {
    const id = `${Date.now()}-${Math.random()}`;
    setToasts((atual) => [...atual, { id, tipo, mensagem }]);
    setTimeout(() => setToasts((atual) => atual.filter((t) => t.id !== id)), 6000);
  }, []);

  const carregarPainel = useCallback(async () => {
    try {
      const resposta = await api.get('/dashboard');
      setDados(resposta);
    } catch (err) {
      if (err.status === 401) setSessao({ carregando: false, autenticado: false, protecaoAtiva: true });
    }
  }, []);

  useEffect(() => {
    api
      .get('/auth/session')
      .then((r) => setSessao({ carregando: false, autenticado: r.autenticado, protecaoAtiva: r.protecaoAtiva }))
      .catch(() => setSessao({ carregando: false, autenticado: false, protecaoAtiva: false }));
  }, []);

  useEffect(() => {
    if (!sessao.autenticado) return undefined;
    carregarPainel();
    timer.current = setInterval(carregarPainel, 15000);
    return () => clearInterval(timer.current);
  }, [sessao.autenticado, carregarPainel]);

  async function entrar(evento) {
    evento.preventDefault();
    setErroLogin('');
    try {
      await api.post('/auth/login', { password: senha });
      setSessao({ carregando: false, autenticado: true, protecaoAtiva: true });
      setSenha('');
    } catch (err) {
      setErroLogin(err.message);
    }
  }

  async function sair() {
    try {
      await api.post('/auth/logout');
    } catch {
      /* sessão já encerrada */
    }
    setSessao({ carregando: false, autenticado: false, protecaoAtiva: sessao.protecaoAtiva });
  }

  if (sessao.carregando) {
    return (
      <div className="tela-central">
        <div className="spinner" />
        <p>Carregando painel…</p>
      </div>
    );
  }

  if (!sessao.autenticado) {
    return (
      <div className="tela-central">
        <form className="login-cartao" onSubmit={entrar}>
          <div className="login-marca">
            <span className="marca-ponto" />
            Automação Telegram
          </div>
          <h1>Acesso ao painel</h1>
          <p className="texto-suave">Informe a senha configurada em APP_PASSWORD para gerenciar seus envios automáticos.</p>
          <label className="campo">
            <span>Senha</span>
            <input
              type="password"
              value={senha}
              onChange={(e) => setSenha(e.target.value)}
              autoFocus
              autoComplete="current-password"
              placeholder="••••••••"
            />
          </label>
          {erroLogin && <p className="form-erro">{erroLogin}</p>}
          <button type="submit" className="botao primario largo">
            Entrar
          </button>
        </form>
      </div>
    );
  }

  return (
    <div className="app">
      <aside className={`barra-lateral ${menuAberto ? 'aberta' : ''}`}>
        <div className="marca">
          <span className="marca-ponto" />
          <div>
            <strong>Automação</strong>
            <small>Telegram 24/7</small>
          </div>
        </div>
        <nav>
          {ABAS.map((item) => (
            <button
              key={item.id}
              type="button"
              className={`nav-item ${aba === item.id ? 'ativo' : ''}`}
              onClick={() => {
                setAba(item.id);
                setMenuAberto(false);
              }}
            >
              <Icone nome={item.id} />
              <span>{item.rotulo}</span>
            </button>
          ))}
        </nav>
        <div className="lateral-rodape">
          <div className={`selo ${dados?.automacaoAtiva ? 'ok' : 'neutro'}`}>
            {dados?.automacaoAtiva ? 'Automação ativa' : 'Automação pausada'}
          </div>
          <div className="lateral-hora">
            <span>{dados?.agoraLocal || '--'}</span>
            <small>{dados?.timezone || 'America/Bahia'}</small>
          </div>
          {sessao.protecaoAtiva && (
            <button type="button" className="botao fantasma pequeno" onClick={sair}>
              Sair
            </button>
          )}
        </div>
      </aside>

      <main className="conteudo">
        <header className="topo">
          <button type="button" className="botao-icone menu-toggle" onClick={() => setMenuAberto((v) => !v)} aria-label="Menu">
            ☰
          </button>
          <div>
            <h1>{ABAS.find((a) => a.id === aba)?.rotulo}</h1>
            <p className="texto-suave">
              {dados?.worker?.ativo
                ? `Agendador do servidor ativo · verificado ${dados.worker.ultimoTickEm ? new Date(dados.worker.ultimoTickEm).toLocaleTimeString('pt-BR') : ''}`
                : 'Monitorando o agendador do servidor'}
            </p>
          </div>
          <button type="button" className="botao secundario" onClick={carregarPainel}>
            Atualizar
          </button>
        </header>

        {!sessao.protecaoAtiva && (
          <div className="aviso">
            <strong>Painel sem senha.</strong> Defina a variável de ambiente <code>APP_PASSWORD</code> nas configurações do
            aplicativo para exigir login.
          </div>
        )}

        <div className="vista">
          {aba === 'painel' && <Dashboard dados={dados} />}
          {aba === 'agendamentos' && <Schedules notificar={notificar} />}
          {aba === 'conexoes' && <Connections notificar={notificar} />}
          {aba === 'historico' && <History notificar={notificar} />}
          {aba === 'configuracoes' && <Settings notificar={notificar} dados={dados} aoAtualizar={carregarPainel} />}
        </div>
      </main>

      <div className="toasts">
        {toasts.map((t) => (
          <div key={t.id} className={`toast ${t.tipo}`}>
            {t.mensagem}
          </div>
        ))}
      </div>
    </div>
  );
}
