#!/usr/bin/env bash
# Substitui os dados do StoryBook no servidor pelos do pacote enviado do PC.
# Antes de substituir, salva um backup em apps/backups/.
# Serve só para a base antiga (de antes dos usuários): na primeira partida da
# versão com login, ela é copiada para a conta do administrador.
set -euo pipefail

cd "${APPS_DIR:-/home/ubuntu/apps}"
PACOTE="${1:-storybook-dados.tar.gz}"

[ -f "$PACOTE" ] || { echo "Pacote não encontrado: $PACOTE"; exit 1; }
if sudo test -f storybook/data/accounts.db; then
  echo "Este servidor já tem contas de usuário; o pacote antigo não teria efeito. Nada foi alterado."
  exit 1
fi
CONTEUDO="$(tar tzf "$PACOTE")"
grep -qx 'storybook.db' <<<"$CONTEUDO" || { echo "O pacote não contém storybook.db"; exit 1; }

echo "Os dados atuais do servidor serão substituídos pelos do pacote."
read -r -p "Continuar? [s/N] " RESPOSTA
[[ "$RESPOSTA" =~ ^[sS]$ ]] || { echo "Cancelado."; exit 0; }

docker compose stop storybook
trap 'docker compose start storybook' EXIT   # religa mesmo se algo falhar

# Roda dentro de um container porque os arquivos de dados pertencem ao root
no_volume() { docker compose run --rm --no-deps -T storybook "$@"; }

mkdir -p backups
BACKUP="backups/storybook-$(date +%F-%H%M%S).tar.gz"
no_volume tar czf - -C /app/data . </dev/null >"$BACKUP"
echo "Backup salvo em $BACKUP"

# Os arquivos -wal e -shm antigos precisam sair junto, senão corrompem o banco novo
no_volume sh -c 'rm -rf /app/data/storybook.db* /app/data/stories && tar xzf - -C /app/data' <"$PACOTE"

echo "Dados migrados."
