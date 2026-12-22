<?php

declare(strict_types=1);

namespace DoctrineMigrations;

use Doctrine\DBAL\Schema\Schema;
use Doctrine\DBAL\Schema\Table;
use Doctrine\Migrations\AbstractMigration;

/**
 * Phase 3 portable schema additions: MR head commit SHA tracking, per-user
 * review state tracking (request-changes / unresolved discussion SHA & approval
 * retention), and per-user standup clear markers. Built via standard DDL and
 * Doctrine DBAL's Table builder so identical schema runs on SQLite and
 * PostgreSQL.
 */
final class Version20261222000002 extends AbstractMigration
{
    public function up(Schema $schema): void
    {
        $this->addSql('ALTER TABLE merge_requests ADD COLUMN head_sha VARCHAR(64) DEFAULT NULL');

        $reviewStates = new Table('user_review_states');
        $reviewStates->addColumn('merge_request_id', 'integer');
        $reviewStates->addColumn('user_id', 'integer');
        $reviewStates->addColumn('requested_changes_at', 'datetime', ['notnull' => false]);
        $reviewStates->addColumn('requested_changes_sha', 'string', ['length' => 64, 'notnull' => false]);
        $reviewStates->addColumn('discussion_at', 'datetime', ['notnull' => false]);
        $reviewStates->addColumn('discussion_sha', 'string', ['length' => 64, 'notnull' => false]);
        $reviewStates->addColumn('approved_at', 'datetime', ['notnull' => false]);
        $reviewStates->addColumn('updated_at', 'datetime');
        $reviewStates->setPrimaryKey(['merge_request_id', 'user_id']);
        $reviewStates->addIndex(['user_id'], 'idx_user_review_states_user');
        $this->addTableSql($reviewStates);

        $standupClears = new Table('standup_clears');
        $standupClears->addColumn('user_id', 'integer');
        $standupClears->addColumn('cleared_at', 'datetime');
        $standupClears->addColumn('cleared_mr_ids', 'text', ['default' => '[]']);
        $standupClears->setPrimaryKey(['user_id']);
        $this->addTableSql($standupClears);
    }

    public function down(Schema $schema): void
    {
        $this->addSql($this->platform->getDropTableSQL('standup_clears'));
        $this->addSql($this->platform->getDropTableSQL('user_review_states'));
        $this->addSql('ALTER TABLE merge_requests DROP COLUMN head_sha');
    }

    private function addTableSql(Table $table): void
    {
        foreach ($this->platform->getCreateTableSQL($table) as $sql) {
            $this->addSql($sql);
        }
    }
}
