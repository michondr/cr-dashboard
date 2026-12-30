<?php

declare(strict_types=1);

namespace DoctrineMigrations;

use Doctrine\DBAL\Schema\Schema;
use Doctrine\Migrations\AbstractMigration;

/**
 * Extends `standup_clears` with independent per-user Clear-merged markers
 * (`merged_cleared_at`, `merged_cleared_mr_ids`) and allows `cleared_at` to be
 * nullable so users can clear the Merged column without affecting Approved.
 */
final class Version20261230000001 extends AbstractMigration
{
    public function getDescription(): string
    {
        return 'Add merged_cleared_at and merged_cleared_mr_ids columns to standup_clears';
    }

    public function up(Schema $schema): void
    {
        $this->addSql('ALTER TABLE standup_clears ALTER COLUMN cleared_at DROP NOT NULL');
        $this->addSql(
            'ALTER TABLE standup_clears ADD COLUMN IF NOT EXISTS merged_cleared_at TIMESTAMP(0) WITHOUT TIME ZONE NULL',
        );
        $this->addSql(
            "ALTER TABLE standup_clears ADD COLUMN IF NOT EXISTS merged_cleared_mr_ids TEXT NOT NULL DEFAULT '[]'",
        );
    }

    public function down(Schema $schema): void
    {
        $this->addSql('ALTER TABLE standup_clears DROP COLUMN IF EXISTS merged_cleared_mr_ids');
        $this->addSql('ALTER TABLE standup_clears DROP COLUMN IF EXISTS merged_cleared_at');
    }
}
