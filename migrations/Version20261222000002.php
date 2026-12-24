<?php

declare(strict_types=1);

namespace DoctrineMigrations;

use Doctrine\DBAL\Schema\Schema;
use Doctrine\Migrations\AbstractMigration;

/**
 * Adds the `active_watchers` presence table so the refresh worker can
 * dynamically prioritize queued MRs for currently watching users.
 */
final class Version20261222000002 extends AbstractMigration
{
    public function getDescription(): string
    {
        return 'Add active_watchers table for watcher-aware MR refresh queue prioritization';
    }

    public function up(Schema $schema): void
    {
        $this->addSql(<<<'SQL'
            CREATE TABLE IF NOT EXISTS active_watchers (
                client_id VARCHAR(64) PRIMARY KEY,
                user_id INTEGER NULL,
                username VARCHAR(128) NULL,
                hidden_users_json TEXT NOT NULL DEFAULT '[]',
                last_seen_at BIGINT NOT NULL
            )
            SQL);
        $this->addSql('CREATE INDEX IF NOT EXISTS idx_active_watchers_last_seen ON active_watchers (last_seen_at)');
    }

    public function down(Schema $schema): void
    {
        $this->addSql('DROP TABLE IF EXISTS active_watchers');
    }
}
