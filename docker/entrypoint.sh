#!/bin/sh
set -e

# php-fpm and background workers run as www-data, while /app is owned by root
# and /var/lib/cr-dashboard/repos is a named volume that starts root-owned.
# Ensure writable cache, logs, and bare Git mirror directories before startup.
mkdir -p /app/var/cache /app/var/log /var/lib/cr-dashboard/repos
chown -R www-data:www-data /app/var
chown -R www-data:www-data /var/lib/cr-dashboard

# Materialize the runtime environment as /app/.env, the base file Symfony's
# runtime boots from (autoload_runtime.php -> Dotenv::bootEnv('/app/.env')).
cat > /app/.env <<EOF
APP_ENV=${APP_ENV:-prod}
APP_DEBUG=${APP_DEBUG:-0}
APP_SECRET=${APP_SECRET:-change-me}
DATABASE_URL=${DATABASE_URL:-postgresql://cr:cr@postgres:5432/cr_dashboard?serverVersion=17&charset=utf8}
GITLAB_URL=${GITLAB_URL:-}
GITLAB_GROUP=${GITLAB_GROUP:-}
GITLAB_TOKEN=${GITLAB_TOKEN:-}
GITLAB_RPS=${GITLAB_RPS:-8}
GITLAB_PROJECTS=${GITLAB_PROJECTS:-}
RETENTION_DAYS=${RETENTION_DAYS:-90}
REQUIRED_APPROVALS=${REQUIRED_APPROVALS:-2}
JIRA_URL=${JIRA_URL:-}
SLACK_TOKEN=${SLACK_TOKEN:-}
SLACK_CHANNEL=${SLACK_CHANNEL:-}
APP_URL=${APP_URL:-}
MERCURE_URL=${MERCURE_URL:-http://127.0.0.1:3000/.well-known/mercure}
MERCURE_JWT_SECRET=${MERCURE_JWT_SECRET:-change-me}
GIT_REPOS_DIR=${GIT_REPOS_DIR:-/var/lib/cr-dashboard/repos}
EOF

# Exported so supervisord's mercure program can read it via
# %(ENV_MERCURE_JWT_SECRET)s and sign/verify with the same secret as PHP.
export MERCURE_JWT_SECRET=${MERCURE_JWT_SECRET:-change-me}

# Wait briefly for PostgreSQL to accept connections before running migrations.
ATTEMPT=0
until su-exec www-data php /app/bin/console doctrine:migrations:migrate --no-interaction --allow-no-migration; do
    ATTEMPT=$((ATTEMPT + 1))
    if [ "$ATTEMPT" -ge 15 ]; then
        echo "Failed to run database migrations after ${ATTEMPT} attempts." >&2
        exit 1
    fi
    echo "Waiting for PostgreSQL before retrying migrations (${ATTEMPT}/15)..." >&2
    sleep 2
done

# Start nginx, php-fpm, Mercure, scheduler, and refresh-worker under supervisor.
exec /usr/bin/supervisord -c /etc/supervisord.conf
