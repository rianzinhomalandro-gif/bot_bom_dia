# Automação de Mensagens para Telegram

Sistema completo de mensagens automáticas para grupos do Telegram: painel administrativo,
backend com agendador persistente, envio pela **API oficial do Telegram Bot API** e histórico
completo de execuções. Funciona sem o site aberto, sem celular ligado e sem navegador.

---

## 1. O que o sistema faz

- Cadastro de **quantos bots e grupos** você quiser (cada conexão tem nome, token e chat ID).
- **Agendamentos independentes**: horário livre (ex.: 06:00, 07:30, 20:52), mensagem própria,
  grupos de destino próprios, dias da semana e ativação individual.
- Envio **em negrito** por padrão (`parse_mode: HTML` → `<b>mensagem</b>`), preservando emojis,
  pontuação, espaços e quebras de linha. Caracteres especiais (`&`, `<`, `>`) são escapados
  corretamente para não quebrar a formatação.
- **Agendador no servidor** rodando a cada 15 segundos, com fuso horário configurável
  (padrão `America/Bahia`), persistência em banco, proteção contra duplicidade,
  retentativas com backoff e recuperação após reinício.
- **Histórico** com status `ENVIADA`, `PENDENTE`, `TENTANDO NOVAMENTE`, `ERRO`, data/hora,
  grupo de destino, número de tentativas e a resposta bruta da API do Telegram.
- **Painel** com total de agendamentos, grupos conectados, próximo envio, enviadas hoje,
  status geral da automação e monitor do worker.

---

## 2. Como rodar

```bash
npm install          # instala dependências
npm run build        # compila o painel (client/dist)
npm start            # inicia servidor + agendador na porta 3000
```

Desenvolvimento local com proxy da API:

```bash
npm run dev
```

Testes do núcleo (agendador, fuso, negrito, anti-duplicidade):

```bash
npm test
```

O servidor escuta em `0.0.0.0` na porta `process.env.PORT` (padrão `3000`).

---

## 3. Variáveis de ambiente (Settings → Environment variables)

| Variável | Obrigatória | Função |
|---|---|---|
| `APP_PASSWORD` | recomendada | Senha do painel. Quando definida, o painel exige login (sessão em cookie HttpOnly, validade de 12h). |
| `APP_ENCRYPTION_KEY` | recomendada | Chave usada para criptografar (AES-256-GCM) os tokens dos bots. Se ausente, uma chave é gerada uma única vez em `data/secret.key`. |
| `CRON_SECRET` | opcional | Habilita `POST /api/cron/tick` para um cron externo (ver seção 6). |
| `DATA_DIR` | opcional | Diretório do banco SQLite (padrão `./data`). Em hospedagem com disco persistente, aponte para o mount do disco. |
| `TELEGRAM_API_BASE` | opcional | Troca a base da API (usado apenas em testes). |
| `PORT` | injetada pela hospedagem | Porta HTTP. |

**Nunca** coloque tokens de bot no frontend, no repositório ou em arquivos públicos.
Os tokens são gravados criptografados no banco e a API devolve apenas `••••••••`.

---

## 4. Configurando um bot e um grupo no Telegram

1. No Telegram, fale com **@BotFather** → `/newbot` → escolha nome e usuário.
2. Copie o **token** (formato `123456789:AA...`).
3. Adicione o bot **ao grupo** de destino.
4. Dê permissão de **enviar mensagens** ao bot no grupo (ou torne-o administrador).
5. Obtenha o **chat ID** do grupo:
   - Grupos/supergrupos começam com `-100...` (ex.: `-1001234567890`);
   - Alternativa: envie uma mensagem no grupo e abra
     `https://api.telegram.org/bot<TOKEN>/getUpdates` para ler `chat.id`.
6. No painel, abra **Conexões → Nova conexão**, informe nome, token e chat ID e clique em
   **Testar**. O botão **Enviar teste** publica uma mensagem real no grupo.

> Sem o bot no grupo e sem permissão de envio, a API retorna erro — o sistema registra
> exatamente essa resposta no histórico.

---

## 5. Como a automação funciona (24/7)

- Um laço único no processo do servidor (`server/scheduler.js`) acorda a cada **15 segundos**.
- Para cada agendamento ativo, calcula a hora local no fuso configurado e, quando o horário
  vence (dentro de uma janela de recuperação de 60 minutos), cria uma **execução persistida**
  por grupo de destino.
- Um **índice único** (`schedule_id + connection_id + run_date`) impede que a mesma mensagem
  seja enviada duas vezes no mesmo dia — mesmo com reinício, reprocessamento ou dois cliques.
- O envio só é considerado bem-sucedido quando a API do Telegram responde `ok: true`;
  a mensagem recebe status `ENVIADA` e o `message_id` é guardado.
- Falhas de rede, `429` (limite da API) e `5xx` viram `TENTANDO NOVAMENTE` com backoff
  exponencial (30s, 1min, 5min, 15min…), respeitando `retry_after` quando o Telegram informa.
  Erros definitivos (`400/401/403`: chat inválido, bot removido, bloqueado) encerram em `ERRO`.
- O estado do worker (último tick, contador de ticks, último erro) fica gravado no banco e é
  exibido no painel.
- Após reinício do processo, o agendador retoma do banco: execuções pendentes continuam,
  e a janela de recuperação cobre horários perdidos durante a queda.

**Importante:** o agendador roda no servidor, não no navegador. Nenhum `setInterval` do
frontend é usado para disparar mensagens.

---

## 6. Manter a automação ativa com cron externo (opcional, recomendado)

O agendador interno já funciona sozinho enquanto o processo está de pé. Para reforço
(ou caso a hospedagem suspenda o processo por inatividade), configure um cron externo
que "acorda" a automação a cada minuto:

```bash
# 1. Defina CRON_SECRET nas variáveis de ambiente (ex.: um valor aleatório longo)
# 2. Configure o cron apontando para a URL publicada:
* * * * * curl -fsS -X POST "https://SEU-APP.exemplo.com/api/cron/tick" \
            -H "x-cron-key: SEU_CRON_SECRET" > /dev/null
```

Serviços gratuitos de cron HTTP (cron-job.org, UptimeRobot, GitHub Actions com schedule)
funcionam com essa rota. A chamada é **idempotente**: se o horário já foi processado,
nada é reenviado. Sem `CRON_SECRET` configurado a rota responde `403` e fica desativada.

---

## 7. Endpoints principais da API

| Método | Rota | Descrição |
|---|---|---|
| `GET` | `/api/health` | Saúde do processo e do worker. |
| `GET` | `/api/dashboard` | Métricas, próximos envios, últimas execuções e estado do worker. |
| `GET/POST/PUT/DELETE` | `/api/connections` | CRUD de conexões (bot + grupo). |
| `POST` | `/api/connections/:id/test` | Valida token e acesso ao chat via `getMe`/`getChat`. |
| `POST` | `/api/connections/:id/send-test` | Envia mensagem real de teste. |
| `GET/POST/PUT/DELETE` | `/api/schedules` | CRUD de agendamentos. |
| `POST` | `/api/schedules/:id/toggle` | Ativa/desativa. |
| `POST` | `/api/schedules/:id/enviar-agora` | Disparo imediato manual (registrado no histórico). |
| `GET` | `/api/history` | Histórico paginado, filtro por status. |
| `POST` | `/api/history/:id/retry` | Reprocessa uma execução com erro. |
| `GET/PUT` | `/api/settings` | Fuso horário, automação ligada/desligada, tentativas, retenção. |
| `GET` | `/api/backup` | Exporta configurações (sem tokens por padrão). |
| `POST` | `/api/backup/restore` | Importa um backup. |
| `POST` | `/api/cron/tick` | Gatilho externo autenticado por `x-cron-key`. |

Todas as rotas `/api/*` (exceto `health`, `auth` e `cron`) exigem sessão quando
`APP_PASSWORD` está definido.

---

## 8. Estrutura do projeto

```
server/
  index.js       API HTTP + entrega do painel compilado
  scheduler.js   agendador (tick 15s, anti-duplicidade, retentativas, heartbeat)
  telegram.js    cliente da API oficial (sendMessage, getMe, getChat)
  db.js          SQLite (sql.js/WASM) com gravação atômica em disco
  crypto.js      AES-256-GCM para tokens de bot
  time.js        fuso horário, próxima ocorrência, conversão local→UTC
  settings.js    configurações validadas e persistidas
  auth.js        sessão do painel (cookie HttpOnly)
client/
  src/App.jsx    navegação: Painel, Agendamentos, Conexões, Histórico, Configurações
  src/views/     telas do painel
tests/
  automation.test.js  testes do agendador, fuso, negrito e duplicidade
data/            banco SQLite e chave de criptografia (gerados em runtime)
```

---

## 9. Persistência e backup

- Os dados ficam em `data/automacao-telegram.sqlite` (ou em `DATA_DIR`).
- Em hospedagem sem disco persistente, o arquivo sobrevive a reinícios do processo, mas é
  recriado em um novo deploy. Use **Configurações → Exportar backup** antes de publicar
  uma versão nova, e **Importar backup** depois, ou configure um disco persistente e
  aponte `DATA_DIR` para ele.
- Nenhuma mensagem é marcada como enviada sem confirmação `ok: true` da API do Telegram.

---

## 10. Segurança

- Tokens criptografados com AES-256-GCM (IV aleatório por registro) e nunca devolvidos ao
  navegador.
- Login opcional por senha com sessão assinada em cookie `HttpOnly` + `SameSite=Lax`.
- Validação de chat ID, horário (`HH:MM`), fuso horário (`Intl`), dias da semana e limites
  numéricos antes de qualquer gravação.
- Limite de tentativas por execução, backoff e respeito ao `retry_after` da API.
- Registro de logs de erro no banco e no console do servidor.
