<?php

declare(strict_types=1);

namespace DoctrineMigrations;

use Doctrine\DBAL\Schema\Schema;
use Doctrine\Migrations\AbstractMigration;

/**
 * Adds nullable `web_url` column to `pipelines` so GitLab's authoritative
 * pipeline URL can be persisted during sync (while already-synced rows fall
 * back to deriving `/-/pipelines/{id}` from `merge_requests.web_url`).
 */
final class Version20261224000001 extends AbstractMigration
{
    public function getDescription(): string
    {
        return 'Add nullable web_url column to pipelines table';
    }

    public function up(Schema $schema): void
    {
        $this->addSql('ALTER TABLE pipelines ADD COLUMN IF NOT EXISTS web_url VARCHAR(500) NULL');
    }

    public function down(Schema $schema): void
    {
        $this->addSql('ALTER TABLE pipelines DROP COLUMN IF EXISTS web_url');
    }
}
