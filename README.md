# Trama 🧵

**Trama** é um chat de roleplay **local e auto-hospedado** com **memória persistente**,
usando a API gratuita da **NVIDIA NIM**. O nome vem de "trama" — o enredo de uma
história *e* o ato de tecer: suas histórias são tecidas em memória para nunca se
perderem. Sem dependências externas — só o Node embutido (`node:sqlite`, `crypto`, `fetch`).

![Node 22.5+](https://img.shields.io/badge/node-%E2%89%A522.5-3c873a) ![zero deps](https://img.shields.io/badge/deps-zero-blue) ![licença MIT](https://img.shields.io/badge/license-MIT-lightgrey)

## Recursos

### Personagens e conversas
- **Elenco de 12 personagens semente** em gêneros e épocas variadas (ficção científica,
  fantasia medieval, terror vitoriano, cyberpunk, cangaço, folclore brasileiro, noir...).
- **Qualquer conta logada cria personagens** com ficha completa: nome, slogan, gênero,
  época, persona, **idade**, **aparência**, cenário, saudação e exemplos de diálogo —
  com **contadores de caracteres** em cada campo e `{{user}}` substituível no cenário
  e na saudação (vira o nome do seu perfil na história).
- **Múltiplos perfis por usuário** — crie quantos quiser e escolha com quem conversar
  num seletor ("Com quem conversar?"), trocando de companheiro de história a um clique.
- **Remixar (⧉)**: copie um personagem existente para criar sua própria variação.
- **Posse**: editar/apagar é do dono (ou admin); o filtro **"⭐ Meus"** separa os seus.
- **Imagem de perfil**: suba uma capa ou gere a imagem a partir da descrição
  (**✨ Gerar da descrição** — usa nome, tagline, gênero, época, idade e aparência).
- **Favoritar** personagens, **título próprio** por história e **filtro por gênero**.

### Memória anti-esquecimento (5 camadas)
1. **Janela verbatim** — últimas mensagens preservadas integralmente;
2. **Resumo rolante** — a parte antiga é compactada automaticamente quando o contexto enche;
3. **RAG vetorial** — cada mensagem vira um embedding; o passado relevante volta a cada turno;
4. **Pontos importantes automáticos** — a cada poucas mensagens, eventos, decisões,
   promessas e segredos são extraídos e salvos sozinhos (sem esperar a compactação);
5. **Fatos** — fatos notáveis reinjetados no prompt, visíveis no painel de memória (🧠).

### Profundidade psicológica
O prompt instrui cada personagem a manter **voz e traços próprios sob pressão**:
conflitos não se resolvem depressa, não há desculpas fáceis, ações seguem a personalidade
e o modelo reage a detalhes (tom, silêncio, lágrimas). Consistência acima de tudo.

### Fluxo de história
- **Streaming** em tempo real (SSE) com keep-alive contra quedas de proxy.
- **▶ Continuar** — não quer responder? O botão continua a resposta de onde parou,
  na mesma mensagem. Funciona também para retomar após queda de conexão.
- **🔄 Regerar** e **↩️ Refazer a partir daqui** (bifurcar a história de qualquer ponto).
- **✏️ Editar qualquer mensagem** manualmente e revisar a memória.
- **Voz (🔊)** — respostas lidas em voz alta no navegador.
- **Exportar (.txt)** e **💾 Backup** do banco de dados.
- **Ir para o final (⬇)** — botão flutuante para voltar à mensagem mais nova.
- **Polidor condicional** — respostas "picotadas" são reescritas em prosa corrida
  (só quando o detector dispara; falha nunca perde o texto).

### Contas e segurança
- **Contas com níveis**: a primeira conta vira **admin**; as demais são **normais**.
  Cada conversa e personagem criado é privado da conta.
- Senhas com hash **scrypt** + sessões por cookie HttpOnly (30 dias).
- **`REGISTER_CODE`** opcional: mantém o cadastro fechado para quem não tem o código.
- **SQLite local** — histórico e memórias ficam em `data/trama.db`; só o prompt do
  turno sai para a API do modelo.

### Interface
- **Responsivo** — celular e tablet com layout próprio (gaveta ☰, tela cheia,
  fonte confortável e área segura de notch).

## Como rodar

1. **Coloque sua chave** no arquivo `.env` (copie de `.env.example`):
   ```
   cp .env.example .env
   ```
   e preencha `NIM_API_KEY=nvapi-...` (pegue em https://build.nvidia.com → GET API Key).

2. **Inicie o servidor** (Node 22.5+):
   ```
   node server.js
   ```
   ou `npm start`

3. Abra **http://localhost:3000** e **crie sua conta** — a primeira vira admin.

## Celular e tablet

O servidor escuta em `0.0.0.0` por padrão — celular e tablet na mesma rede Wi-Fi
acessam pelo IP do computador (o banner ao iniciar mostra o endereço, ex.:
`http://192.168.2.5:3000`). No Windows, permita o Node no Firewall na primeira
pergunta. Para aceitar somente o computador, use `HOST=127.0.0.1` no `.env`.

### Fora de casa: acesso remoto com Tailscale

Para usar o Trama de qualquer lugar sem expor o servidor à internet aberta,
o caminho mais simples e seguro é o [Tailscale](https://tailscale.com)
(rede privada entre seus aparelhos, grátis para uso pessoal):

1. Instale o Tailscale no servidor e nos celulares (`1.800.555.1234`-style
   conta Google/Microsoft serve).
2. No servidor: `tailscale up` (Windows: app da barra de tarefas).
3. No celular, abra o app do Tailscale e conecte.
4. Acesse `http://<nome-do-servidor>:3000` — o Trama responde como se vocês
   estivessem na mesma rede, em qualquer lugar.

Nada de abrir porta no roteador: o tráfego vai criptografado pela rede do
Tailscale (WireGuard) e o `REGISTER_CODE` continua protegendo o cadastro.

### App instalável (PWA)

O Trama pode ser instalado na tela inicial do celular (Chrome/Android: menu
⋮ → "Adicionar à tela inicial"; iPhone: Safari → Compartilhar → "Adicionar
à Tela de Início"). Ele abre em tela cheia com o ícone do Trama, e funciona
com cache de reserva quando o servidor está fora por instantes.

## Configuração (`.env`)

| Variável | Padrão | Descrição |
|----------|--------|-----------|
| `NIM_API_KEY` | — | **obrigatória** — chave da API NVIDIA NIM |
| `CHAT_MODEL` | `nvidia/nemotron-3-ultra-550b-a55b` | modelo de chat (roleplay) |
| `EMBED_MODEL` | `nvidia/nemotron-3.5-embed-1b` | modelo de embeddings (RAG) |
| `THINKING` | `off` | `on` reativa o modo "pensar" (consome cota) |
| `CHAT_MAX_TOKENS` | `4096` | limite de tokens por resposta |
| `MAX_CONTEXT_TOKENS` | `12000` | orçamento do prompt montado |
| `MEM_WINDOW` | `16` | mensagens preservadas verbatim |
| `MEM_RAG_K` | `6` | memórias recuperadas por turno |
| `MEM_POINTS_EVERY` | `6` | mensagens entre extrações automáticas de pontos |
| `MEM_MAX_FACTS` | `30` | fatos injetados no prompt |
| `POLISH` | `on` | polidor de texto condicional |
| `REGISTER_CODE` | vazio | código obrigatório para se cadastrar |
| `COOKIE_SECURE` | vazio | `1` = cookie só em HTTPS (publicação) |
| `IMAGE_PROVIDER` | `pollinations` | gerador de capas: `pollinations` (sem chave), `cloudflare` ou `gemini` |
| `GEMINI_API_KEY` | — | chave do Google AI Studio (se `IMAGE_PROVIDER=gemini`) |
| `GEMINI_IMAGE_MODEL` | `gemini-2.5-flash-image` | modelo de imagem do Gemini |

Os geradores são resilientes: o provedor escolhido é tentado até 2 vezes (a
2ª troca o modelo no Pollinations) e, se indisponível (503 etc.), o sistema
cai automaticamente para os demais provedores configurados — na ordem
pollinations → cloudflare → gemini.

## Fallback de chat

Se a NVIDIA NIM falhar **antes do primeiro token** (fora do ar, cota, timeout),
o app tenta automaticamente os próximos provedores que tiverem chave, nesta
ordem: **Cloudflare Workers AI** (mesma conta das capas) → **Groq** →
**OpenRouter** → **Gemini**. Depois do primeiro token entregue não troca de
provedor (evita texto duplicado) e os embeddings ficam só na NIM (preserva o
espaço vetorial da memória RAG). Veja `GROQ_API_KEY`, `OPENROUTER_API_KEY`,
`CF_CHAT_MODEL` e afins no `.env.example`. `CHAT_FALLBACK=off` desliga.

## Estrutura

```
trama/
├── server.js          # servidor HTTP + rotas da API + SSE
├── .env.example       # modelo de configuração (copie para .env)
├── src/
│   ├── nim.js         # cliente NVIDIA NIM (chat, embed, models)
│   ├── auth.js        # contas: hash de senha, sessões, cookies
│   ├── db.js          # schema SQLite + migrações + elenco semente
│   ├── memory.js      # pipeline de memória (resumo + RAG + fatos + pontos)
│   ├── polish.js      # polidor condicional de respostas
│   └── prompts.js     # montagem do system prompt (inclui profundidade psicológica)
├── public/
│   └── index.html     # interface responsiva + tela de login (arquivo único)
├── deploy/            # exemplo de serviço systemd para publicação
└── data/              # banco criado em runtime (não versionado)
```

## API (resumo)

| Método | Rota | Acesso | Descrição |
|--------|------|--------|-----------|
| POST | `/api/auth/register` | pública* | cria conta (a 1ª vira admin; *exige `REGISTER_CODE` se definido) |
| POST | `/api/auth/login` | pública | abre sessão (cookie) |
| GET | `/api/characters` | logado | elenco (favoritos, posse, filtros) |
| POST | `/api/characters` | logado | cria personagem (dono: quem criou) |
| PUT/DELETE | `/api/characters/:id` | dono/admin | edita/apaga personagem |
| POST | `/api/characters/:id/cover` | logado | envia ou **gera** imagem de perfil |
| GET | `/api/conversations?characterId=` | logado | suas conversas |
| POST | `/api/conversations/:id/messages` | dono | mensagem → SSE da resposta |
| POST | `/api/conversations/:id/regenerate` | dono | reescreve a última resposta |
| POST | `/api/conversations/:id/continue` | dono | continua a última resposta |
| POST | `/api/conversations/:id/refrom` | dono | refaz a história a partir de um ponto |
| PUT | `/api/conversations/:id/title` | dono | título próprio da história |
| GET | `/api/conversations/:id/memory` | dono | fatos + resumo rolante |
| GET | `/api/conversations/:id/export` | dono | exporta a conversa em .txt |
| GET | `/api/conversations/search?q=` | logado | busca profunda em todas as mensagens |
| POST | `/api/conversations/:id/scene-photo` | dono | gera imagem anime do momento (📷) |
| GET/POST | `/api/conversations/:id/checkpoints` | dono | lista/cria pontos de save |
| POST | `/api/conversations/:id/checkpoints/:id/restore` | dono | volta a história ao ponto |
| GET | `/api/chat/status` | logado | cadeia de provedores de chat (badge) |
| GET | `/api/admin/usage` | admin | uso de tokens por personagem |

## Modelos

- **Chat (padrão):** `nvidia/nemotron-3-ultra-550b-a55b` — testado e aprovado para RP em PT-BR.
- **Embeddings:** `nvidia/nemotron-3.5-embed-1b` — leve e rápido.

Prefira modelos instruct/chat para roleplay; o modo "pensar" vem desligado por padrão
(`THINKING=off`), pois reasoning tokens consomem a cota de `max_tokens` e cortam respostas.

## Publicação (opcional)

Veja `deploy/trama.service` (exemplo de serviço systemd) para rodar em um servidor
proprio com reinício automático. Em produção, defina `COOKIE_SECURE=1` e
`REGISTER_CODE` para fechar o cadastro.

## Contribuindo

Issues e pull requests são bem-vindos! Para rodar os testes locais:

```
node scripts/test-continue.mjs     # botão continuar
node scripts/test-key-points.mjs   # salvamento automático de pontos
```

## Licença

[MIT](LICENSE) — use, modifique e distribua livremente.