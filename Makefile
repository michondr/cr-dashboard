# cr-dashboard development Makefile.
#
# Override PHP / Composer per invocation when needed:
#
#   make test PHP=php8.5
#
# The quality gate mirrors what CI enforces: `make gate` before committing.

.PHONY: help install update test lint phpcs phpcs-fix phpstan gate \
	fixture test-frontend test-smoke screenshot check \
	migrate migrate-status migrate-diff db-reset cache-clear \
	sync sync-full rank-users gitlab-probe serve \
	docker-build docker-up docker-down docker-down-clean docker-logs \
	docker-exec docker-migrate docker-sync docker-sync-full docker-rank-users \
	docker-build-prod docker-up-prod docker-down-prod docker-down-clean-prod docker-logs-prod \
	docker-exec-prod docker-migrate-prod docker-sync-prod docker-sync-full-prod docker-rank-users-prod

.DEFAULT_GOAL := help

# --- Tooling (overridable) ---------------------------------------------------

PHP      ?= php
COMPOSER ?= composer

CONSOLE  := $(PHP) bin/console
BIN      := vendor/bin
FRONTEND := tests/frontend

# The dev stack (bind-mounted source) is the default; the production stack
# (baked image, authoritative classmap) is the -prod variant.
DOCKER_COMPOSE      := docker compose -f docker-compose.dev.yml
DOCKER_COMPOSE_PROD := docker compose

# --- Help --------------------------------------------------------------------

help: ## Show this help
	@grep -hE '^[a-zA-Z_-]+:.*?## .*$$' $(MAKEFILE_LIST) \
		| awk 'BEGIN {FS = ":.*?## "}; {printf "  \033[36m%-20s\033[0m %s\n", $$1, $$2}'

# --- PHP dependencies ----------------------------------------------------------

install: ## Install PHP dependencies (composer install)
	$(COMPOSER) install

update: ## Update PHP dependencies (composer update)
	$(COMPOSER) update

# --- Quality gate -------------------------------------------------------------

test: ## Run the PHPUnit suite against PostgreSQL (ARGS="--filter=...")
	$(PHP) $(BIN)/phpunit $(ARGS)

phpstan: ## Static analysis at level 10
	$(PHP) $(BIN)/phpstan analyse --memory-limit=1G

phpcs: ## Coding standards check (PSR-12 + Slevomat)
	$(PHP) $(BIN)/phpcs

phpcs-fix: ## Auto-fix coding standards (phpcbf)
	$(PHP) $(BIN)/phpcbf

lint: ## Syntax-check every PHP file in src/migrations/tests
	@find src migrations tests -name '*.php' -print0 | xargs -0 -n1 $(PHP) -l >/dev/null

gate: test phpstan phpcs ## Full quality gate: PHPUnit + PHPStan + phpcs

# --- Frontend -----------------------------------------------------------------

fixture: ## Regenerate tests/frontend/fixture-data.json
	$(PHP) $(FRONTEND)/generate-fixture.php

test-frontend: ## Node unit tests (markdown, toggle, phase2-4 modules)
	npm run test:frontend

test-smoke: ## Playwright end-to-end tests against the fixture server
	npm run test:smoke

screenshot: ## Regenerate README screenshots via Playwright
	npm run screenshot

check: gate test-frontend test-smoke ## Everything: backend gate + frontend

# --- Database / migrations ----------------------------------------------------

migrate: ## Apply pending Doctrine migrations
	$(CONSOLE) doctrine:migrations:migrate --no-interaction

migrate-status: ## Show migration status
	$(CONSOLE) doctrine:migrations:status

migrate-diff: ## Generate a migration from entity changes
	$(CONSOLE) doctrine:migrations:diff

db-reset: ## Drop all tables in the configured PostgreSQL DB and re-migrate (destructive)
	$(CONSOLE) doctrine:schema:drop --full-database --force
	$(MAKE) migrate

cache-clear: ## Clear the Symfony cache
	$(CONSOLE) cache:clear

# --- Sync ----------------------------------------------------------------------

sync: ## Incremental sync from GitLab
	$(CONSOLE) app:sync

sync-full: ## Full backfill from GitLab
	$(CONSOLE) app:sync --full

rank-users: ## Recompute per-user all-time MR counts
	$(CONSOLE) app:rank-users

gitlab-probe: ## Test GitLab connectivity, credentials and group access
	$(CONSOLE) app:gitlab:test

# --- Local server --------------------------------------------------------------

serve: ## PHP built-in server at http://127.0.0.1:8000
	$(PHP) -S 127.0.0.1:8000 -t public public/index.php

# --- Docker (dev stack by default; -prod targets for the baked-image stack) -----

docker-build: ## Build the dev image
	$(DOCKER_COMPOSE) build

docker-build-prod: ## Build the production image
	$(DOCKER_COMPOSE_PROD) build

docker-up: ## Start the dev stack (bind-mounted source + PostgreSQL)
	$(DOCKER_COMPOSE) up -d

docker-up-prod: ## Start the production stack (baked image + PostgreSQL)
	$(DOCKER_COMPOSE_PROD) up -d

docker-down: ## Stop the dev stack (keeps persistent volumes)
	$(DOCKER_COMPOSE) down

docker-down-prod: ## Stop the production stack (keeps persistent volumes)
	$(DOCKER_COMPOSE_PROD) down

docker-down-clean: ## Stop the dev stack and delete volumes (destructive)
	$(DOCKER_COMPOSE) down -v

docker-down-clean-prod: ## Stop the production stack and delete volumes (destructive)
	$(DOCKER_COMPOSE_PROD) down -v

docker-logs: ## Tail the dev container logs
	$(DOCKER_COMPOSE) logs -f

docker-logs-prod: ## Tail the production container logs
	$(DOCKER_COMPOSE_PROD) logs -f

docker-exec: ## Open a shell in the dev container
	$(DOCKER_COMPOSE) exec cr-dashboard sh

docker-exec-prod: ## Open a shell in the production container
	$(DOCKER_COMPOSE_PROD) exec cr-dashboard sh

docker-migrate: ## Run migrations inside the dev container
	$(DOCKER_COMPOSE) exec cr-dashboard php /app/bin/console doctrine:migrations:migrate --no-interaction

docker-migrate-prod: ## Run migrations inside the production container
	$(DOCKER_COMPOSE_PROD) exec cr-dashboard php /app/bin/console doctrine:migrations:migrate --no-interaction

docker-sync: ## Incremental sync inside the dev container
	$(DOCKER_COMPOSE) exec cr-dashboard php /app/bin/console app:sync

docker-sync-prod: ## Incremental sync inside the production container
	$(DOCKER_COMPOSE_PROD) exec cr-dashboard php /app/bin/console app:sync

docker-sync-full: ## Full backfill inside the dev container
	$(DOCKER_COMPOSE) exec cr-dashboard php /app/bin/console app:sync --full

docker-sync-full-prod: ## Full backfill inside the production container
	$(DOCKER_COMPOSE_PROD) exec cr-dashboard php /app/bin/console app:sync --full

docker-rank-users: ## Recompute rank counts inside the dev container
	$(DOCKER_COMPOSE) exec cr-dashboard php /app/bin/console app:rank-users

docker-rank-users-prod: ## Recompute rank counts inside the production container
	$(DOCKER_COMPOSE_PROD) exec cr-dashboard php /app/bin/console app:rank-users
