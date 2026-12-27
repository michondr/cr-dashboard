<?php

declare(strict_types=1);

namespace DoctrineMigrations;

use Doctrine\DBAL\Schema\Schema;
use Doctrine\Migrations\AbstractMigration;

/**
 * Adds nullable `default_branch` column to `projects` so stacked MRs targeting
 * non-default branches can be accurately detected even for repositories whose
 * default branch is `main` or another branch name.
 */
final class Version20261227000002 extends AbstractMigration
{
    public function getDescription(): string
    {
        return 'Add nullable default_branch column to projects table';
    }

    public function up(Schema $schema): void
    {
        $this->addSql('ALTER TABLE projects ADD COLUMN IF NOT EXISTS default_branch VARCHAR(255) NULL');
    }

    public function down(Schema $schema): void
    {
        $this->addSql('ALTER TABLE projects DROP COLUMN IF EXISTS default_branch');
    }
}
