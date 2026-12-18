#!/bin/sh
# Nightly database backup, keeps 14 days. Cron: 30 2 * * * /opt/shop-agent/deploy/backup.sh
set -eu
cd "$(dirname "$0")/.."
mkdir -p backups && chmod 700 backups
f="backups/agent-$(date +%F).sql.gz"
docker compose exec -T db pg_dump -U agent agent > "$f.tmp.sql"
gzip -c "$f.tmp.sql" > "$f.tmp" && rm "$f.tmp.sql" && mv "$f.tmp" "$f"
find backups -name 'agent-*.sql.gz' -mtime +14 -delete
