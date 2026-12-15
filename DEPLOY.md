# Publicar o Trama no seu servidor (Oracle Cloud + Caddy + domínio)

Guia passo a passo para colocar o app no ar com HTTPS no seu domínio, para uso seu e da sua esposa.

**Como funciona:** o app Trama roda no servidor escutando **só** em `127.0.0.1:3000` (inacessível de fora). O **Caddy** recebe o acesso pelo seu domínio (com **certificado HTTPS automático**) e repassa tudo para o app. As únicas portas abertas no servidor são **80 e 443**.

> Substitua em todo o guia: `SEU_USUARIO` (usuário que você usa para acessar o servidor por SSH), `IP_DO_SERVIDOR` (IP público do servidor) e `trama.seudominio.com` (o subdomínio que você escolher).

---

## 1. DNS — aponte o domínio para o servidor

No painel do seu domínio, crie um **registro A**:

- **Nome:** `trama` (ou o subdomínio que preferir)
- **Valor/IP:** `IP_DO_SERVIDOR`

A propagação costuma levar alguns minutos. Teste: `ping trama.seudominio.com` deve mostrar o IP do servidor.

## 2. Firewall — a Oracle tem duas camadas

**a) Console da OCI (Security List / NSG da VCN):**
Compute → sua instância → VCN anexada → Security Lists → **Add Ingress Rules**:
- Origem `0.0.0.0/0`, porta TCP **80** (HTTP)
- Origem `0.0.0.0/0`, porta TCP **443** (HTTPS)

**b) Firewall dentro do servidor:**
- Oracle Linux / RHEL:
  ```bash
  sudo firewall-cmd --permanent --add-service=http --add-service=https
  sudo firewall-cmd --reload
  ```
- Ubuntu / Debian:
  ```bash
  sudo ufw allow 80/tcp && sudo ufw allow 443/tcp && sudo ufw reload
  ```

## 3. Instalar o Node.js (precisa ser ≥ 22.5)

Veja se já tem: `node -v`. Se for menor que 22.5 ou não existir:

- **Oracle Linux / RHEL:**
  ```bash
  curl -fsSL https://rpm.nodesource.com/setup_22.x | sudo bash -
  sudo dnf install -y nodejs
  ```
- **Ubuntu / Debian:**
  ```bash
  curl -fsSL https://deb.nodesource.com/setup_22.x | sudo bash -
  sudo apt install -y nodejs
  ```

Confira e **anote o caminho**: `node -v && which node` (costuma ser `/usr/bin/node`).

## 4. Enviar o app do seu PC

No seu PC (**PowerShell**, dentro da pasta `Workspace`):

```powershell
cd C:\Users\paulo\Documents\Strata\Workspace
tar -czf trama-deploy.tar.gz --exclude=trama/data --exclude=trama/.env --exclude=trama/.git trama
scp trama-deploy.tar.gz SEU_USUARIO@IP_DO_SERVIDOR:~
```

(O arquivo **não inclui** o banco de dados nem o seu `.env` local — como queremos.)

No **servidor**:

```bash
mkdir -p ~/trama
tar -xzf ~/trama-deploy.tar.gz -C ~/trama --strip-components=1
```

## 5. Criar o `.env` no servidor

```bash
nano ~/trama/.env
```

Cole, preenchendo com a sua chave da API (ela está no `.env` local ou no `nim-api-key.txt`):

```
NIM_API_KEY=cole_aqui_sua_chave_nvapi-...
HOST=127.0.0.1
PORT=3000
COOKIE_SECURE=1
# Opcional, mas recomendado: limita o cadastro a quem tiver o código
# (você e sua esposa). Escolha um código forte e guarde só para vocês:
REGISTER_CODE=escolha_um_codigo_forte
```

> `HOST=127.0.0.1` garante que o app nunca fique diretamente exposto — só o Caddy o acessa.

## 6. Primeiro teste

```bash
cd ~/trama
node server.js
```

Em **outro terminal** do servidor: `curl -s http://127.0.0.1:3000/api/health`
Deve responder `"ok": true` e `"key_configured": true`. Se estiver certo, pare com `Ctrl+C`.

## 7. Manter no ar automaticamente (systemd)

Ajuste o arquivo `~/trama/deploy/trama.service` (usuário, caminhos e o caminho do node — marquei as linhas com `AJUSTE`), depois:

```bash
sudo cp ~/trama/deploy/trama.service /etc/systemd/system/trama.service
sudo systemctl daemon-reload
sudo systemctl enable --now trama
sudo systemctl status trama        # deve mostrar "active (running)"
```

Comandos do dia a dia:
- Reiniciar: `sudo systemctl restart trama`
- Logs: `journalctl -u trama -f` (saia com Ctrl+C)

## 8. Caddy — habilitar o seu domínio

Edite o Caddyfile (geralmente `/etc/caddy/Caddyfile`) e adicione:

```
trama.seudominio.com {
    reverse_proxy 127.0.0.1:3000
}
```

E recarregue:

```bash
sudo systemctl reload caddy
```

O Caddy **pede o certificado HTTPS automaticamente** (Let's Encrypt) no primeiro acesso — nada a configurar. Abra **https://trama.seudominio.com** no navegador.

## 9. Primeiro acesso — sua conta e a da sua esposa

Com o banco **vazio** (instalação nova):
1. **Você cria a conta primeiro** → vira **admin** (cadastra, edita e apaga personagens, sobe capas).
2. **Sua esposa cria a conta depois** → usuária normal (escolhe personagens e conversa).
3. Com `REGISTER_CODE` definido, a tela de cadastro mostra um campo "Código de cadastro" — é só passar o código para ela. Depois das duas contas, o cadastro fica fechado para quem não tiver o código.

> Se você não definir `REGISTER_CODE`, o cadastro fica aberto a qualquer pessoa que descobrir o endereço. Nesse caso, defina um código no `.env` e rode `sudo systemctl restart trama` o quanto antes.

## 10. (Opcional) Trazer suas conversas locais para o servidor

Se quiser migrar seu histórico (por exemplo, as conversas da Lía) e sua conta admin local:

1. **No seu PC**, com o app rodando:
   ```powershell
   cd C:\Users\paulo\Documents\Strata\Workspace\trama
   node scripts/backup-db.mjs
   ```
   Cria uma cópia segura em `data\backups\` (pode deixar o app ligado — a cópia é consistente).
2. **Envie a cópia:**
   ```powershell
   scp data\backups\trama_<data>.db SEU_USUARIO@IP_DO_SERVIDOR:~/trama-migrado.db
   ```
3. **No servidor**, troque o banco e reinicie:
   ```bash
   sudo systemctl stop trama
   mv ~/trama-migrado.db ~/trama/data/trama.db
   rm -f ~/trama/data/trama.db-wal ~/trama/data/trama.db-shm
   sudo systemctl start trama
   ```

> Não migrar também é válido: o servidor nasce com os 16 personagens seed (já incluindo os novos) e vocês criam as contas do zero.

## 11. Manutenção

- **Backup do banco** (no servidor): `cd ~/trama && node scripts/backup-db.mjs` — mantém as 7 cópias mais recentes em `data/backups/`. Para automatizar todo dia às 3h, adicione ao `crontab -e` (ajustando usuário e caminhos):
  ```
  0 3 * * * cd /home/SEU_USUARIO/trama && /usr/bin/node scripts/backup-db.mjs >> /home/SEU_USUARIO/trama/data/backups/backup.log 2>&1
  ```
- **Atualizar o app:** altere no seu PC, envie os arquivos que mudaram (ex.: `scp src/db.js SEU_USUARIO@IP_DO_SERVIDOR:~/trama/src/`) e no servidor rode `sudo systemctl restart trama`.
- **Logs se algo der errado:** `journalctl -u trama -n 50 --no-pager`.

## Resumo de segurança (já configurado)

| Proteção | Como |
|---|---|
| App não fica exposto diretamente | `HOST=127.0.0.1` — só o Caddy acessa |
| Tráfego criptografado | Caddy com certificado HTTPS automático |
| Cookie de sessão protegido | `COOKIE_SECURE=1` (só trafega em HTTPS) + `HttpOnly` + `SameSite=Strict` |
| Senhas | scrypt com sal por usuário (nunca em texto puro) |
| Cadastro | `REGISTER_CODE` mantém fechado para o seu grupo |
| Chave da API | Fica no `.env` do servidor (nunca vai para o git) |