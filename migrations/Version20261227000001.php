<?php

declare(strict_types=1);

namespace DoctrineMigrations;

use Doctrine\DBAL\Schema\Schema;
use Doctrine\Migrations\AbstractMigration;

/**
 * Adds nullable `error_dismissed_at` column to `cron_schedules` so users can
 * permanently dismiss scheduled cron failure notifications across page reloads
 * and browser sessions while allowing any future failure to re-surface cleanly.
 */
final class Version20261227000001 extends AbstractMigration
{
    public function getDescription(): string
    {
        return 'Add nullable error_dismissed_at column to cron_schedules table';
    }

    public function up(Schema $schema): void
    {
        $this->addSql('ALTER TABLE cron_schedules ADD COLUMN IF NOT EXISTS error_dismissed_at TIMESTAMPTZ NULL');
    }

    public function down(Schema $schema): void
    {
        $this->addSql('ALTER TABLE cron_schedules DROP COLUMN IF EXISTS error_dismissed_at');
    }
}
