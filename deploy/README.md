# Hospedagem independente do AppJet (VPS própria)

Este diretório contém tudo o que é necessário para rodar o sistema fora do
AppJet, em um servidor seu, com envios 24 horas por dia.

O aplicativo **já está pronto** para esse modo: o agendador, o banco e o envio
são os mesmos que você já usa no painel. Não existe versão "de demonstração".

---

## 1. O que já está pronto no código

| Recurso | Onde |
| --- | --- |
| Agendador no servidor (sem navegador) | `server/scheduler.js` |
| Worker dedicado, sem HTTP, com heartbeat | `server/worker.js` (`npm run worker`) |
| Tick por cron externo autenticado | `POST/GET /api/cron/tick` com `CRON_SECRET` |
| Banco persistente em arquivo | `DATA_DIR/automacao-telegram.sqlite` |
| Recuperação após queda | execuções travadas voltam para a fila |
| Anti-duplicidade | reserva única por agendamento + grupo + dia |
| Isolamento por grupo | uma falha não impede os outros grupos |
| Alertas de falha no Telegram | `server/alerts.js` |
| Histórico com confirmação da API | tabela `runs` (`telegram_message_id`) |

Desligar o laço interno do site (para o worker ser o único a enviar):

```
DISABLE_INTERNAL_SCHEDULER=1
```

---

## 2. Escolha do caminho

### Opção A — VPS com Docker (recomendada, mais simples)

1. Contrate uma VPS (1 vCPU / 1 GB é suficiente) em qualquer provedor.
   Sugestões: Hetzner, DigitalOcean, Contabo, Vultr, Oracle Cloud.
   Sistema: Ubuntu 24.04 LTS.
2. Instale Docker:
   ```bash
   curl -fsSL https://get.docker.com | sh
   ```
3. Envie o projeto para a VPS:
   ```bash
   git clone <url-do-seu-repositorio> /opt/automacao-telegram
   cd /opt/automacao-telegram/deploy
   cp compose-vps.yaml docker-compose.yml
   cp .env.example .env
   nano .env          # defina APP_PASSWORD e CRON_SECRET
   ```
4. Suba o serviço:
   ```bash
   docker compose up -d --build
   docker compose logs -f automacao
   ```
5. Pronto: o painel responde em `http://127.0.0.1:3000` (dentro da VPS) e o
   agendador roda junto, com reinício automático.

O banco fica no volume `automacao-dados`, que sobrevive a reinícios,
atualizações e recriação do contêiner.

### Opção B — VPS com systemd (sem Docker)

1. Instale o Node.js LTS (veja `runtime_releases` do ambiente ou nodejs.org).
2. Copie o projeto para `/opt/automacao-telegram` e rode `npm ci && npm run build`.
3. Crie o usuário e as pastas:
   ```bash
   sudo useradd --system --home /opt/automacao-telegram automacao
   sudo mkdir -p /var/log/automacao-telegram /opt/automacao-telegram/data
   sudo chown -R automacao:automacao /opt/automacao-telegram /var/log/automacao-telegram
   ```
4. Copie `.env.example` para `/opt/automacao-telegram/.env` e preencha.
5. Instale os serviços:
   ```bash
   sudo cp systemd/automacao-web.service /etc/systemd/system/
   sudo systemctl daemon-reload
   sudo systemctl enable --now automacao-web
   sudo systemctl status automacao-web
   ```
6. (Opcional) Agendador em processo separado:
   ```bash
   sudo cp systemd/automacao-worker.service /etc/systemd/system/
   sudo systemctl daemon-reload
   sudo systemctl enable --now automacao-worker
   ```

---

## 3. Domínio próprio e HTTPS

1. No painel do seu registrador (Registro.br, Cloudflare, Namecheap…), crie um
   registro **A** apontando, por exemplo, `automacao.seudominio.com.br` para o
   IP da VPS.
2. Instale o Caddy na VPS e use o `Caddyfile` deste diretório:
   ```bash
   sudo apt install -y caddy
   sudo cp Caddyfile /etc/caddy/Caddyfile
   sudo nano /etc/caddy/Caddyfile     # troque o domínio
   sudo systemctl reload caddy
   ```
   O Caddy emite e renova o certificado HTTPS automaticamente.

Se preferir Nginx, use `proxy_pass http://127.0.0.1:3000;` com os cabeçalhos
`Host`, `X-Forwarded-For` e `X-Forwarded-Proto`.

---

## 4. Variáveis de ambiente

| Nome | Obrigatória | Para que serve |
| --- | --- | --- |
| `APP_PASSWORD` | sim (produção) | protege o painel com senha |
| `CRON_SECRET` | recomendada | autentica `/api/cron/tick` |
| `DATA_DIR` | sim | pasta do banco (volume persistente) |
| `TZ` | recomendada | fuso do sistema (`America/Bahia`) |
| `TELEGRAM_TIMEOUT_MS` | não | limite por chamada ao Telegram |
| `DISABLE_INTERNAL_SCHEDULER` | não | `1` desliga o laço interno do site |
| `TELEGRAM_API_BASE` | não | usado apenas em testes |

Gere a chave do cron com `openssl rand -hex 32`.

---

## 5. Redundância opcional com cron externo

Além do laço interno, qualquer serviço de cron pode chamar o endpoint a cada
minuto. É útil quando o provedor reinicia a máquina ou você quer um vigia
independente:

```bash
curl -fsS -X POST https://automacao.seudominio.com.br/api/cron/tick \
  -H "x-cron-key: $CRON_SECRET"
```

Serviços que funcionam: cron do sistema (`* * * * *`), cron-job.org,
UptimeRobot, EasyCron, GitHub Actions (`.github/workflows/cron-tick.yml`).

O endpoint aceita `POST` ou `GET`, e a chave pode ir em `x-cron-key`, `?key=` ou
`Authorization: Bearer`. Sem a chave correta ele responde 401 e não envia nada.

---

## 6. Monitoramento e logs

- `GET /api/health` mostra `agendadorInterno`, `cronExternoConfigurado`,
  `timezone` e o estado do worker.
- No painel, **Painel** exibe o status da automação e o próximo envio.
- Logs: `docker compose logs -f automacao` ou
  `/var/log/automacao-telegram/*.log`.
- Heartbeat do worker: configuração `worker_heartbeat` no banco e arquivo
  `DATA_DIR/worker-alive` (o healthcheck do compose usa esse arquivo).
- Alertas de falha: ative em **Configurações** e escolha a conexão que recebe o
  aviso (máximo um alerta por hora por grupo, para não inundar o chat).

---

## 7. Backup

O estado inteiro é um arquivo:

```bash
docker run --rm -v automacao-dados:/dados -v "$PWD":/backup alpine \
  tar czf /backup/automacao-$(date +%F).tar.gz -C /dados .
```

Guarde uma cópia fora da VPS. Para restaurar, descompacte no mesmo volume com o
contêiner parado.

---

## 8. O que só você pode fazer

Estas etapas dependem de contas e credenciais suas — não é possível executá-las
de dentro do ambiente AppJet:

1. Contratar a VPS e informar o IP.
2. Registrar/apontar o domínio.
3. Cadastrar o token do bot e o `chat_id` de cada grupo no painel
   (o bot precisa estar no grupo e com permissão de enviar mensagens).
4. Definir `APP_PASSWORD` e `CRON_SECRET` no `.env` do servidor.

Depois disso o sistema envia sozinho, todos os dias, sem depender do AppJet,
do navegador ou do celular.
