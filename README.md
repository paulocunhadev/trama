# Trama 🧵

**Trama** é um chat de roleplay **local** com **memória persistente**, usando a API
gratuita da **NVIDIA NIM**. O nome vem de "trama" — o enredo de uma história *e* o
ato de tecer: suas histórias são tecidas em memória para nunca se perderem.
Sem dependências externas — só o Node embutido (`node:sqlite`, `crypto`, `fetch`).

## Recursos

- **Contas com níveis de acesso:**
  - **Admin** — cadastra, edita e apaga personagens/cenários; conversa normalmente.
  - **Conta normal** — escolhe personagens e conversa; cada conversa é privada da conta.
  - A **primeira conta criada vira admin** (depois é só registrar a segunda conta normal).
  - Senhas com hash **scrypt** (nunca em texto puro) + sessões por cookie HttpOnly (30 dias).
- **Elenco de 12 personagens** em gêneros e épocas variadas: ficção científica,
  fantasia medieval, terror vitoriano, cyberpunk, cangaço, histórico, Japão feudal,
  pós-apocalíptico, folclore brasileiro, romance atual e noir dos anos 1950.
- **Crie seus próprios personagens e cenários** (admin) — ou *remixe* um existente
  (botão ⧉) alterando gênero, época, persona e cenário.
- **Filtro por gênero** na barra lateral, com badges de gênero e época em cada cartão.
- **Memória anti-esquecimento** em 4 camadas:
  1. janela verbatim (últimas mensagens preservadas);
  2. **resumo rolante** — conversa antiga é compactada automaticamente;
  3. **RAG vetorial** — cada mensagem vira um embedding; o passado relevante
     é recuperado a cada turno;
  4. **fatos** — fatos notáveis extraídos e reinjetados.
- **Streaming** em tempo real (SSE) + aviso quando uma resposta atinge o limite de tokens.
- **Responsivo**: funciona em celular e tablet — lista de personagens em gaveta (☰),
  mensagens em tela cheia, campos com fonte confortável para toque e área segura
  de notch. Acessível também pela rede local (veja abaixo).
- **SQLite local** — tudo salvo em `data/trama.db`.
- **Privacidade**: só a chamada ao modelo sai da sua máquina; o histórico fica local.

## Como rodar

1. **Coloque sua chave** no arquivo `.env`:
   ```
   NIM_API_KEY=nvapi-...
   ```
   (pegue em https://build.nvidia.com → GET API Key)

2. **Inicie o servidor** (Node 22.5+):
   ```
   node server.js
   ```
   ou `npm start`

3. Abra **http://localhost:3000** e **crie sua conta** — a primeira vira administradora.
   A segunda conta (do outro usuário) é normal: só escolhe e conversa.

## Celular e tablet

O servidor escuta em `0.0.0.0` por padrão — **celular e tablet na mesma rede Wi-Fi**
acessam pelo IP do computador (o banner ao iniciar mostra o endereço, ex.:
`http://192.168.2.5:3000`).

- No celular/tablet a interface vira **modo retrato**: a lista de personagens abre
  numa gaveta pelo botão ☰, o chat ocupa a tela toda e os campos usam fonte 16px
  (sem zoom automático no iOS).
- Se o celular não conectar, **permita o Node no Firewall do Windows** — na primeira
  vez o Windows costuma abrir uma janela de permissão (marque "Redes privadas").
- Para aceitar **somente o computador** de novo, adicione `HOST=127.0.0.1` no `.env`
  e reinicie o servidor.

## Estrutura

```
trama/
├── server.js          # servidor HTTP + rotas da API + SSE
├── .env               # sua chave NIM (não versionar)
├── src/
│   ├── nim.js         # cliente NVIDIA NIM (chat, embed, models)
│   ├── auth.js        # contas: hash de senha, sessões, cookies
│   ├── db.js          # schema SQLite + elenco semente (12 personagens)
│   ├── memory.js      # pipeline de memória (resumo rolante + RAG + fatos)
│   └── prompts.js     # montagem do system prompt
├── public/
│   └── index.html     # interface responsiva + tela de login (arquivo único)
└── data/
    └── trama.db       # banco criado em runtime
```

## API

| Método | Rota | Acesso | Descrição |
|--------|------|--------|-----------|
| GET  | `/api/health` | pública | status + modelos configurados |
| POST | `/api/auth/register` | pública | `{ username, password }` — a 1ª conta vira admin |
| POST | `/api/auth/login` | pública | `{ username, password }` — abre sessão (cookie) |
| POST | `/api/auth/logout` | qualquer | encerra a sessão |
| GET  | `/api/auth/me` | logado | conta atual |
| GET  | `/api/models` | logado | modelos disponíveis na sua conta |
| GET  | `/api/characters` | logado | lista personagens (com gênero/época) |
| POST | `/api/characters` | **admin** | cria personagem (`name`, `persona`, `genre`, `era`, `tagline`, `scenario`, `greeting`, `examples`) |
| PUT  | `/api/characters/:id` | **admin** | edita personagem (campos parciais) |
| DELETE | `/api/characters/:id` | **admin** | apaga personagem (e suas conversas/memórias) |
| GET  | `/api/conversations?characterId=` | logado | suas conversas (+ as antigas sem dono) |
| POST | `/api/conversations` | logado | cria conversa com o usuário da sessão |
| GET  | `/api/conversations/:id/messages` | dono | histórico |
| POST | `/api/conversations/:id/messages` | dono | envia mensagem (retorna SSE) |

## Modelos

- **Chat (padrão):** `nvidia/nemotron-3-ultra-550b-a55b` — testado e aprovado para RP em PT-BR.
- **Embeddings:** `nvidia/nemotron-3.5-embed-1b` — leve e rápido.

Troque no `.env` se quiser. O modo "pensar" do modelo vem **desligado**
(`THINKING=off`, evita respostas cortadas por reasoning tokens); `CHAT_MAX_TOKENS`
padrão é 4096. Modelos de *raciocínio* puro podem não responder em RP — prefira instruct/chat.

## Limites da API NIM (tier gratuito)

- ~40 requisições/min — mais que suficiente para 2 usuários.
- Sem SLA; latência pode variar. Evite modelos que podem ser descontinuados.
- O histórico **não** sai da sua máquina; apenas o prompt do turno é enviado à NIM.

## Próximos passos (ideias)

- Adicionar provedor **local** (Ollama/llama.cpp) como "tier vanilla" offline.
- Exportar/importar conversas.
- Admin conseguir ver/apagar conversas de outras contas.
- Troca de senha pela interface.