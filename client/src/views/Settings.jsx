import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../api.js';

export default function Settings({ notificar, dados, aoAtualizar }) {
  const [config, setConfig] = useState(null);
  const [meta, setMeta] = useState({ protecaoAtiva: false, cronExternoConfigurado: false, timezonesComuns: [] });
  const [salvando, setSalvando] = useState(false);
  const [importando, setImportando] = useState(false);
  const arquivo = useRef(null);

  const carregar = useCallback(async () => {
    try {
      const resposta = await api.get('/settings');
      setConfig(resposta.settings);
      setMeta({
        protecaoAtiva: resposta.protecaoAtiva,
        cronExternoConfigurado: resposta.cronExternoConfigurado,
        timezonesComuns: resposta.timezonesComuns || [],
      });
    } catch (err) {
      notificar('erro', err.message);
    }
  }, [notificar]);

  useEffect(() => {
    carregar();
  }, [carregar]);

  function alterar(chave, valor) {
    setConfig((atual) => ({ ...atual, [chave]: valor }));
  }

  async function salvar(evento) {
    evento.preventDefault();
    setSalvando(true);
    try {
      const resposta = await api.put('/settings', { settings: config });
      setConfig(resposta.settings);
      notificar('ok', 'Configurações salvas.');
      if (aoAtualizar) aoAtualizar();
    } catch (err) {
      notificar('erro', err.message);
    } finally {
      setSalvando(false);
    }
  }

  async function importarBackup(evento) {
    const file = evento.target.files && evento.target.files[0];
    if (!file) return;
    setImportando(true);
    try {
      const texto = await file.text();
      const json = JSON.parse(texto);
      const resposta = await api.post('/backup/restore', json);
      notificar('ok', `Backup restaurado: ${resposta.conexoes} conexão(ões) e ${resposta.agendamentos} agendamento(s).`);
      carregar();
      if (aoAtualizar) aoAtualizar();
    } catch (err) {
      notificar('erro', `Falha ao importar: ${err.message}`);
    } finally {
      setImportando(false);
      if (arquivo.current) arquivo.current.value = '';
    }
  }

  if (!config) {
    return (
      <div className="carregando">
        <div className="spinner" />
      </div>
    );
  }

  const urlCron = `${window.location.origin}/api/cron/tick`;

  return (
    <div className="pilha">
      <form className="painel-bloco" onSubmit={salvar}>
        <div className="bloco-topo">
          <div>
            <h2>Configurações gerais</h2>
            <p className="texto-suave">Aplicadas a todos os agendamentos que não definem fuso próprio.</p>
          </div>
          <button type="submit" className="botao primario" disabled={salvando}>
            {salvando ? 'Salvando…' : 'Salvar alterações'}
          </button>
        </div>

        <div className="grade-2">
          <label className="campo">
            <span>Fuso horário padrão</span>
            <select value={config.timezone} onChange={(e) => alterar('timezone', e.target.value)}>
              {meta.timezonesComuns.map((tz) => (
                <option key={tz} value={tz}>
                  {tz}
                </option>
              ))}
              {!meta.timezonesComuns.includes(config.timezone) && <option value={config.timezone}>{config.timezone}</option>}
            </select>
            <small className="form-ajuda">Os horários dos agendamentos são interpretados neste fuso.</small>
          </label>

          <label className="campo">
            <span>Tolerância de atraso (minutos)</span>
            <input
              type="number"
              min="0"
              max="720"
              value={config.grace_minutes}
              onChange={(e) => alterar('grace_minutes', e.target.value)}
            />
            <small className="form-ajuda">
              Se o servidor ficar indisponível, envios atrasados até esse limite ainda são disparados.
            </small>
          </label>

          <label className="campo">
            <span>Máximo de tentativas por envio</span>
            <input
              type="number"
              min="1"
              max="10"
              value={config.max_attempts}
              onChange={(e) => alterar('max_attempts', e.target.value)}
            />
            <small className="form-ajuda">Retentativas com espera crescente respeitando os limites do Telegram.</small>
          </label>

          <label className="campo">
            <span>Retenção do histórico (dias)</span>
            <input
              type="number"
              min="0"
              max="3650"
              value={config.retention_days}
              onChange={(e) => alterar('retention_days', e.target.value)}
            />
            <small className="form-ajuda">0 desativa a limpeza automática do histórico.</small>
          </label>
        </div>

        <div className="grade-2">
          <label className="checkbox-linha">
            <input
              type="checkbox"
              checked={config.automation_enabled === '1'}
              onChange={(e) => alterar('automation_enabled', e.target.checked ? '1' : '0')}
            />
            <span>
              <strong>Automação ativa</strong>
              <small>Quando desativada, nenhum envio automático é disparado.</small>
            </span>
          </label>

          <label className="checkbox-linha">
            <input
              type="checkbox"
              checked={config.bold_default === '1'}
              onChange={(e) => alterar('bold_default', e.target.checked ? '1' : '0')}
            />
            <span>
              <strong>Negrito por padrão</strong>
              <small>Novos agendamentos são criados com a mensagem em negrito.</small>
            </span>
          </label>
        </div>
      </form>

      <section className="painel-bloco">
        <div className="bloco-topo">
          <h2>Segurança</h2>
        </div>
        <div className="monitor">
          <div className="monitor-item">
            <span>Login do painel</span>
            <strong>{meta.protecaoAtiva ? 'Ativo (APP_PASSWORD)' : 'Desativado'}</strong>
          </div>
          <div className="monitor-item">
            <span>Tokens dos bots</span>
            <strong>AES-256-GCM no servidor</strong>
          </div>
          <div className="monitor-item">
            <span>Chave de cron externo</span>
            <strong>{meta.cronExternoConfigurado ? 'Configurada' : 'Não configurada'}</strong>
          </div>
          <div className="monitor-item">
            <span>Status da automação</span>
            <strong>{dados?.automacaoAtiva ? 'Ativa' : 'Pausada'}</strong>
          </div>
        </div>
        <p className="form-ajuda">
          As variáveis <code>APP_PASSWORD</code>, <code>APP_ENCRYPTION_KEY</code> e <code>CRON_SECRET</code> são definidas nas
          configurações do aplicativo (variáveis de ambiente), nunca no navegador.
        </p>
      </section>

      <section className="painel-bloco">
        <div className="bloco-topo">
          <div>
            <h2>Agendador externo (opcional)</h2>
            <p className="texto-suave">
              O agendador interno roda 24/7 junto ao servidor. Para redundância, um cron externo pode chamar o endpoint abaixo
              a cada minuto com o cabeçalho <code>x-cron-key</code>.
            </p>
          </div>
        </div>
        <div className="caixa-codigo">
          <code>POST {urlCron}</code>
        </div>
        <small className="form-ajuda">
          Sem <code>CRON_SECRET</code> configurado o endpoint responde 403 — o agendador interno continua funcionando normalmente.
        </small>
      </section>

      <section className="painel-bloco">
        <div className="bloco-topo">
          <div>
            <h2>Backup</h2>
            <p className="texto-suave">Exporte ou restaure conexões e agendamentos em um arquivo JSON.</p>
          </div>
          <div className="linha-botoes">
            <a className="botao secundario" href="/api/backup" download>
              Exportar sem tokens
            </a>
            <a className="botao secundario" href="/api/backup?secrets=1" download>
              Exportar com tokens
            </a>
            <button type="button" className="botao" onClick={() => arquivo.current?.click()} disabled={importando}>
              {importando ? 'Importando…' : 'Importar backup'}
            </button>
            <input ref={arquivo} type="file" accept="application/json" hidden onChange={importarBackup} />
          </div>
        </div>
      </section>
    </div>
  );
}
