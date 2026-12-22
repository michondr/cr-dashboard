<?php

declare(strict_types=1);

namespace DoctrineMigrations;

use Doctrine\DBAL\Schema\Schema;
use Doctrine\Migrations\AbstractMigration;

/**
 * Adds PostgreSQL-native enhancements:
 *  1. `refresh_queue.fetching_started_at` for stale-lock recovery with
 *     `FOR UPDATE SKIP LOCKED` atomic dequeue.
 *  2. Read-only analytics views (`v_mr_current_sizes`,
 *     `v_mr_first_reviewer_activity`) for SQL-native leaderboard & graph queries.
 *  3. Lightweight `LISTEN / NOTIFY` trigger functions & triggers on
 *     `refresh_queue`, `sync_state` (`refresh_requested`), `active_watchers`,
 *     and `cron_schedules` for near-0ms worker and scheduler wakeups.
 */
final class Version20261222000003 extends AbstractMigration
{
    public function getDescription(): string
    {
        return 'Add refresh_queue stale-lock column, analytics views, and PostgreSQL LISTEN/NOTIFY triggers';
    }

    public function up(Schema $schema): void
    {
        $this->addSql('ALTER TABLE refresh_queue ADD COLUMN IF NOT EXISTS fetching_started_at BIGINT NULL');
        $this->addSql(
            'CREATE INDEX IF NOT EXISTS idx_refresh_queue_state_fetching
             ON refresh_queue (state, fetching_started_at)',
        );

        $this->addSql(<<<'SQL'
            CREATE OR REPLACE VIEW v_mr_current_sizes AS
            SELECT
                c.merge_request_id,
                SUM(COALESCE(c.additions, 0) + COALESCE(c.deletions, 0))::double precision AS line_count
            FROM commits c
            WHERE c.current = TRUE
            GROUP BY c.merge_request_id
            SQL);

        $this->addSql(<<<'SQL'
            CREATE OR REPLACE VIEW v_mr_first_reviewer_activity AS
            SELECT
                merge_request_id,
                user_id,
                MIN(created_at) AS first_activity_at
            FROM (
                SELECT merge_request_id, user_id, created_at FROM approvals
                UNION ALL
                SELECT merge_request_id, user_id, created_at FROM discussions
            ) AS reviewer_events
            GROUP BY merge_request_id, user_id
            SQL);

        $this->addSql(<<<'SQL'
            CREATE OR REPLACE FUNCTION cr_notify_refresh_queue()
            RETURNS trigger
            LANGUAGE plpgsql
            AS $$
            BEGIN
                IF TG_OP = 'INSERT'
                    OR (NEW.state = 'queued' AND OLD.state IS DISTINCT FROM 'queued')
                THEN
                    PERFORM pg_notify('cr_refresh_queue', NEW.mr_id::text);
                END IF;
                RETURN NEW;
            END;
            $$
            SQL);

        $this->addSql('DROP TRIGGER IF EXISTS trg_refresh_queue_notify ON refresh_queue');
        $this->addSql(<<<'SQL'
            CREATE TRIGGER trg_refresh_queue_notify
            AFTER INSERT OR UPDATE ON refresh_queue
            FOR EACH ROW
            EXECUTE FUNCTION cr_notify_refresh_queue()
            SQL);

        $this->addSql(<<<'SQL'
            CREATE OR REPLACE FUNCTION cr_notify_refresh_requested()
            RETURNS trigger
            LANGUAGE plpgsql
            AS $$
            BEGIN
                IF NEW.key = 'refresh_requested' AND NEW.value = '1' THEN
                    PERFORM pg_notify('cr_refresh_queue', 'requested');
                END IF;
                RETURN NEW;
            END;
            $$
            SQL);

        $this->addSql('DROP TRIGGER IF EXISTS trg_sync_state_refresh_notify ON sync_state');
        $this->addSql(<<<'SQL'
            CREATE TRIGGER trg_sync_state_refresh_notify
            AFTER INSERT OR UPDATE ON sync_state
            FOR EACH ROW
            EXECUTE FUNCTION cr_notify_refresh_requested()
            SQL);

        $this->addSql(<<<'SQL'
            CREATE OR REPLACE FUNCTION cr_notify_active_watchers()
            RETURNS trigger
            LANGUAGE plpgsql
            AS $$
            BEGIN
                IF EXISTS (SELECT 1 FROM refresh_queue WHERE state = 'queued') THEN
                    PERFORM pg_notify('cr_refresh_queue', 'watchers');
                END IF;
                RETURN NEW;
            END;
            $$
            SQL);

        $this->addSql('DROP TRIGGER IF EXISTS trg_active_watchers_notify ON active_watchers');
        $this->addSql(<<<'SQL'
            CREATE TRIGGER trg_active_watchers_notify
            AFTER INSERT OR UPDATE ON active_watchers
            FOR EACH ROW
            EXECUTE FUNCTION cr_notify_active_watchers()
            SQL);

        $this->addSql(<<<'SQL'
            CREATE OR REPLACE FUNCTION cr_notify_cron_schedules()
            RETURNS trigger
            LANGUAGE plpgsql
            AS $$
            BEGIN
                PERFORM pg_notify('cr_cron_schedules', COALESCE(NEW.job_key, OLD.job_key, ''));
                RETURN COALESCE(NEW, OLD);
            END;
            $$
            SQL);

        $this->addSql('DROP TRIGGER IF EXISTS trg_cron_schedules_notify ON cron_schedules');
        $this->addSql(<<<'SQL'
            CREATE TRIGGER trg_cron_schedules_notify
            AFTER INSERT OR UPDATE OR DELETE ON cron_schedules
            FOR EACH ROW
            EXECUTE FUNCTION cr_notify_cron_schedules()
            SQL);
    }

    public function down(Schema $schema): void
    {
        $this->addSql('DROP TRIGGER IF EXISTS trg_cron_schedules_notify ON cron_schedules');
        $this->addSql('DROP FUNCTION IF EXISTS cr_notify_cron_schedules()');
        $this->addSql('DROP TRIGGER IF EXISTS trg_active_watchers_notify ON active_watchers');
        $this->addSql('DROP FUNCTION IF EXISTS cr_notify_active_watchers()');
        $this->addSql('DROP TRIGGER IF EXISTS trg_sync_state_refresh_notify ON sync_state');
        $this->addSql('DROP FUNCTION IF EXISTS cr_notify_refresh_requested()');
        $this->addSql('DROP TRIGGER IF EXISTS trg_refresh_queue_notify ON refresh_queue');
        $this->addSql('DROP FUNCTION IF EXISTS cr_notify_refresh_queue()');
        $this->addSql('DROP VIEW IF EXISTS v_mr_first_reviewer_activity');
        $this->addSql('DROP VIEW IF EXISTS v_mr_current_sizes');
        $this->addSql('DROP INDEX IF EXISTS idx_refresh_queue_state_fetching');
        $this->addSql('ALTER TABLE refresh_queue DROP COLUMN IF EXISTS fetching_started_at');
    }
}
