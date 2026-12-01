#!/usr/bin/env bash
# 在伺服器上執行：deploy.sh <image>
# 需要環境變數 GHCR_USER / GHCR_TOKEN（由 GitHub Actions 的 GITHUB_TOKEN 帶入，只在這次部署期間有效）
set -euo pipefail

image=$1
cd "$(dirname "$0")"

# 第一次部署時產生金鑰（只有這台主機上有）。之後要加 worker 或換金鑰，直接改 secrets.env 再跑一次這支或 docker compose up -d
if [ ! -f secrets.env ]; then
  umask 077
  {
    echo "# 呼叫端（名稱:金鑰，逗號分隔）：網站和歐陽小俠各一把"
    echo "CLIENT_TOKENS=web:$(openssl rand -hex 32),xiaoxia:$(openssl rand -hex 32)"
    echo "# worker（名稱:金鑰，逗號分隔）：每台電腦可以各一把，要停掉某台時刪掉它的就好"
    echo "WORKER_TOKENS=home:$(openssl rand -hex 32)"
  } > secrets.env
  echo "==> 產生了新的 secrets.env"
fi

{
  echo "COMPOSE_PROJECT_NAME=yt-relay"
  echo "IMAGE=$image"
} > .env

echo "$GHCR_TOKEN" | docker login ghcr.io -u "$GHCR_USER" --password-stdin
trap 'docker logout ghcr.io >/dev/null' EXIT

docker network inspect ouyang-web >/dev/null 2>&1 || docker network create ouyang-web

docker compose pull
# 換版時連著的 worker 會斷線再自動重連；進行中的工作會失敗（工作只放在記憶體）
if ! docker compose up -d --wait --wait-timeout 60; then
  docker compose logs --tail 50
  exit 1
fi

repo=${image%:*}
docker image ls --filter "reference=$repo" --format '{{.Repository}}:{{.Tag}}' \
  | grep -vxF -e "$image" -e "$repo:latest" \
  | xargs -r docker image rm >/dev/null || true
docker image prune -f >/dev/null
curl -fsS http://127.0.0.1:9040/healthz
echo
