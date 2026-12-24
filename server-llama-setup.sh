#!/usr/bin/env bash
# Configura llama.cpp como fallback do Trama no servidor novo:
#   llama.service       -> chat   (Llama-3.2-3B-Instruct Q4_K_M, porta 8890)
#   llama-embed.service -> embed  (Qwen3-Embedding-0.6B Q8_0,  porta 8891)
# Uso: bash server-llama-setup.sh
set -euo pipefail

MODELS=/home/ubuntu/models
BIN=""
# 1) llama-server no PATH ou em caminhos comuns
for c in llama-server /usr/local/bin/llama-server /usr/bin/llama-server "$HOME/llama.cpp/build/bin/llama-server"; do
  if command -v "$c" >/dev/null 2>&1 || [ -x "$c" ]; then BIN="$c"; break; fi
done
# 2) binario unificado `llama`: usa o serve-child (servidor puro), pois o
#    wrapper `llama serve` gerencia UM unico service por maquina e briga de
#    porta entre duas instancias (chat + embed precisam de duas).
if [ -z "$BIN" ] && command -v llama >/dev/null 2>&1; then
  BIN="$(command -v llama) serve-child"
fi
if [ -z "$BIN" ]; then
  echo "ERRO: nao achei o binario. Rode e me mande a saida:"
  echo "  command -v llama llama-server; ls -l /usr/local/bin/llama* /usr/bin/llama* 2>/dev/null"
  exit 1
fi
echo "binario: $BIN"
$BIN --version 2>/dev/null | head -1 || true

mkdir -p "$MODELS"
cd "$MODELS"
echo "== baixando modelos =="
[ -f Llama-3.2-3B-Instruct-Q4_K_M.gguf ] || wget -q --show-progress \
  https://huggingface.co/bartowski/Llama-3.2-3B-Instruct-GGUF/resolve/main/Llama-3.2-3B-Instruct-Q4_K_M.gguf
[ -f Qwen3-Embedding-0.6B-Q8_0.gguf ] || wget -q --show-progress \
  https://huggingface.co/Qwen/Qwen3-Embedding-0.6B-GGUF/resolve/main/Qwen3-Embedding-0.6B-Q8_0.gguf
ls -lh "$MODELS"

echo "== systemd =="
sudo tee /etc/systemd/system/llama.service >/dev/null <<EOF
[Unit]
Description=llama.cpp chat server (Trama fallback local)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=ubuntu
ExecStart=$BIN --host 127.0.0.1 --port 8890 --model $MODELS/Llama-3.2-3B-Instruct-Q4_K_M.gguf --ctx-size 8192
Restart=always
RestartSec=5
Nice=10

[Install]
WantedBy=multi-user.target
EOF

sudo tee /etc/systemd/system/llama-embed.service >/dev/null <<EOF
[Unit]
Description=llama.cpp embedding server (Trama RAG local)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=ubuntu
ExecStart=$BIN --host 127.0.0.1 --port 8891 --embedding --model $MODELS/Qwen3-Embedding-0.6B-Q8_0.gguf --ctx-size 4096
Restart=always
RestartSec=5
Nice=10

[Install]
WantedBy=multi-user.target
EOF

sudo systemctl daemon-reload
sudo systemctl enable --now llama.service llama-embed.service
sleep 6
systemctl is-active llama.service llama-embed.service || true

echo "== testes =="
echo "-- /v1/models (chat 8890):"
curl -s --max-time 10 http://127.0.0.1:8890/v1/models | head -c 300; echo
echo "-- embedding (8891):"
curl -s --max-time 20 http://127.0.0.1:8891/v1/embeddings \
  -H 'Content-Type: application/json' \
  -d '{"model":"Qwen3-Embedding-0.6B-Q8_0","input":"teste de embedding"}' | head -c 200; echo

CHID=$(curl -s --max-time 10 http://127.0.0.1:8890/v1/models | sed -n 's/.*"id":"\([^"]*\)".*/\1/p' | head -1)
[ -n "$CHID" ] || CHID=Llama-3.2-3B-Instruct-Q4_K_M.gguf

ENVF=/home/ubuntu/Servidores/Trama/.env
if [ -f "$ENVF" ]; then
  echo "== atualizando $ENVF =="
  sudo sed -i \
    -e "s|^LOCAL_BASE_URL=.*|LOCAL_BASE_URL=http://127.0.0.1:8890/v1|" \
    -e "s|^LOCAL_MODEL=.*|LOCAL_MODEL=$CHID|" \
    -e "s|^LOCAL_EMBED_BASE_URL=.*|LOCAL_EMBED_BASE_URL=http://127.0.0.1:8891/v1|" \
    -e "s|^LOCAL_EMBED_MODEL=.*|LOCAL_EMBED_MODEL=Qwen3-Embedding-0.6B-Q8_0|" \
    "$ENVF"
  grep -n "^LOCAL_" "$ENVF"
  sudo systemctl restart trama 2>/dev/null && systemctl is-active trama || echo "(trama ausente ou inativo — inicie depois)"
else
  echo "(.env do Trama nao encontrado em $ENVF — ajuste LOCAL_* manualmente)"
fi

echo "== pronto =="