<?php

declare(strict_types=1);

namespace DoctrineMigrations;

use Doctrine\DBAL\Schema\Schema;
use Doctrine\DBAL\Schema\Table;
use Doctrine\Migrations\AbstractMigration;

/**
 * Phase 4 portable schema additions:
 * - merge_requests: target_branch, source_branch, commits_behind_target
 * - mr_coverage_cache: Cobertura XML line-coverage cache keyed by (project_id, commit_sha)
 * - review_checkpoints: per-user, per-MR continuous scroll/file/commit & seen_files checkpoints
 *
 * Built via standard DDL and Doctrine DBAL's Table builder so identical schema
 * runs cleanly on both SQLite and PostgreSQL.
 */
final class Version20261222000003 extends AbstractMigration
{
    public function up(Schema $schema): void
    {
        $this->addSql('ALTER TABLE merge_requests ADD COLUMN target_branch VARCHAR(255) DEFAULT NULL');
        $this->addSql('ALTER TABLE merge_requests ADD COLUMN source_branch VARCHAR(255) DEFAULT NULL');
        $this->addSql('ALTER TABLE merge_requests ADD COLUMN commits_behind_target INTEGER DEFAULT NULL');

        $coverage = new Table('mr_coverage_cache');
        $coverage->addColumn('project_id', 'integer');
        $coverage->addColumn('commit_sha', 'string', ['length' => 64]);
        $coverage->addColumn('pipeline_id', 'integer', ['notnull' => false]);
        $coverage->addColumn('available', 'boolean', ['default' => false]);
        $coverage->addColumn('reason', 'text', ['notnull' => false]);
        $coverage->addColumn('coverage_json', 'text', ['notnull' => false]);
        $coverage->addColumn('updated_at', 'datetime');
        $coverage->setPrimaryKey(['project_id', 'commit_sha']);
        $this->addTableSql($coverage);

        $checkpoints = new Table('review_checkpoints');
        $checkpoints->addColumn('gitlab_user_id', 'integer');
        $checkpoints->addColumn('merge_request_id', 'integer');
        $checkpoints->addColumn('head_sha', 'string', ['length' => 64, 'notnull' => false]);
        $checkpoints->addColumn('last_commit_sha', 'string', ['length' => 64, 'notnull' => false]);
        $checkpoints->addColumn('last_file_path', 'string', ['length' => 512, 'notnull' => false]);
        $checkpoints->addColumn('scroll_offset', 'integer', ['default' => 0]);
        $checkpoints->addColumn('seen_files_json', 'text', ['default' => '{}']);
        $checkpoints->addColumn('updated_at', 'datetime');
        $checkpoints->setPrimaryKey(['gitlab_user_id', 'merge_request_id']);
        $checkpoints->addIndex(['merge_request_id'], 'idx_review_checkpoints_mr');
        $this->addTableSql($checkpoints);
    }

    public function down(Schema $schema): void
    {
        $this->addSql($this->platform->getDropTableSQL('review_checkpoints'));
        $this->addSql($this->platform->getDropTableSQL('mr_coverage_cache'));
        $this->addSql('ALTER TABLE merge_requests DROP COLUMN commits_behind_target');
        $this->addSql('ALTER TABLE merge_requests DROP COLUMN source_branch');
        $this->addSql('ALTER TABLE merge_requests DROP COLUMN target_branch');
    }

    private function addTableSql(Table $table): void
    {
        foreach ($this->platform->getCreateTableSQL($table) as $sql) {
            $this->addSql($sql);
        }
    }
}
