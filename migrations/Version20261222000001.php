<?php

declare(strict_types=1);

namespace DoctrineMigrations;

use Doctrine\DBAL\Schema\Schema;
use Doctrine\DBAL\Schema\Table;
use Doctrine\Migrations\AbstractMigration;

/**
 * Phase 2 portable schema additions: shared app settings, live DB-backed cron
 * schedules, and shared "Request a column" submissions. Built via Doctrine
 * DBAL's Table builder so identical DDL runs natively on SQLite and PostgreSQL.
 */
final class Version20261222000001 extends AbstractMigration
{
    public function up(Schema $schema): void
    {
        $appSettings = new Table('app_settings');
        $appSettings->addColumn('setting_key', 'string', ['length' => 100]);
        $appSettings->addColumn('setting_value', 'text');
        $appSettings->addColumn('updated_at', 'datetime');
        $appSettings->setPrimaryKey(['setting_key']);
        $this->addTableSql($appSettings);

        $cronSchedules = new Table('cron_schedules');
        $cronSchedules->addColumn('job_key', 'string', ['length' => 64]);
        $cronSchedules->addColumn('cron_expression', 'string', ['length' => 100]);
        $cronSchedules->addColumn('enabled', 'boolean', ['default' => true]);
        $cronSchedules->addColumn('last_run_at', 'datetime', ['notnull' => false]);
        $cronSchedules->addColumn('last_status', 'string', ['length' => 32, 'notnull' => false]);
        $cronSchedules->addColumn('last_error', 'text', ['notnull' => false]);
        $cronSchedules->addColumn('next_run_at', 'datetime', ['notnull' => false]);
        $cronSchedules->addColumn('updated_at', 'datetime');
        $cronSchedules->setPrimaryKey(['job_key']);
        $this->addTableSql($cronSchedules);

        $columnRequests = new Table('column_requests');
        $columnRequests->addColumn('id', 'integer', ['autoincrement' => true]);
        $columnRequests->addColumn('column_name', 'string', ['length' => 120]);
        $columnRequests->addColumn('description', 'text');
        $columnRequests->addColumn('requested_by', 'string', ['length' => 120, 'default' => '']);
        $columnRequests->addColumn('status', 'string', ['length' => 24, 'default' => 'open']);
        $columnRequests->addColumn('created_at', 'datetime');
        $columnRequests->addColumn('resolved_at', 'datetime', ['notnull' => false]);
        $columnRequests->setPrimaryKey(['id']);
        $columnRequests->addIndex(['status', 'created_at'], 'idx_column_requests_status');
        $this->addTableSql($columnRequests);
    }

    public function down(Schema $schema): void
    {
        $this->addSql($this->platform->getDropTableSQL('column_requests'));
        $this->addSql($this->platform->getDropTableSQL('cron_schedules'));
        $this->addSql($this->platform->getDropTableSQL('app_settings'));
    }

    private function addTableSql(Table $table): void
    {
        foreach ($this->platform->getCreateTableSQL($table) as $sql) {
            $this->addSql($sql);
        }
    }
}
