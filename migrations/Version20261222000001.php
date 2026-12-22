<?php

declare(strict_types=1);

namespace DoctrineMigrations;

use Doctrine\DBAL\Schema\Schema;
use Doctrine\DBAL\Schema\Table;
use Doctrine\Migrations\AbstractMigration;

/**
 * Consolidated PostgreSQL-native baseline schema for CR Dashboard v2 covering
 * core GitLab sync tables, refresh queue, shared settings, live cron schedules,
 * column requests, reviewer Kanban states, standup clears, Cobertura coverage
 * cache, and continuous review checkpoints.
 */
final class Version20261222000001 extends AbstractMigration
{
    private const TABLES_IN_REVERSE = [
        'review_checkpoints',
        'mr_coverage_cache',
        'standup_clears',
        'user_review_states',
        'column_requests',
        'cron_schedules',
        'app_settings',
        'refresh_queue',
        'sync_state',
        'jobs',
        'pipelines',
        'commits',
        'discussions',
        'approvals',
        'merge_requests',
        'projects',
        'users',
    ];

    public function up(Schema $schema): void
    {
        $users = new Table('users');
        $users->addColumn('id', 'integer');
        $users->addColumn('name', 'string', ['length' => 255]);
        $users->addColumn('username', 'string', ['length' => 255]);
        $users->addColumn('avatar_url', 'string', ['length' => 500, 'notnull' => false]);
        $users->addColumn('mr_count', 'integer', ['default' => 0]);
        $users->addColumn('ranked_at', 'datetime', ['notnull' => false]);
        $users->setPrimaryKey(['id']);
        $this->addTableSql($users);

        $projects = new Table('projects');
        $projects->addColumn('id', 'integer');
        $projects->addColumn('path_with_namespace', 'string', ['length' => 500]);
        $projects->addColumn('name', 'string', ['length' => 255, 'default' => '']);
        $projects->addColumn('avatar_url', 'string', ['length' => 500, 'notnull' => false]);
        $projects->setPrimaryKey(['id']);
        $this->addTableSql($projects);

        $mergeRequests = new Table('merge_requests');
        $mergeRequests->addColumn('id', 'integer');
        $mergeRequests->addColumn('iid', 'integer');
        $mergeRequests->addColumn('project_id', 'integer');
        $mergeRequests->addColumn('title', 'string', ['length' => 500]);
        $mergeRequests->addColumn('description', 'text', ['notnull' => false]);
        $mergeRequests->addColumn('author_id', 'integer');
        $mergeRequests->addColumn('state', 'string', ['length' => 16]);
        $mergeRequests->addColumn('draft', 'boolean', ['default' => false]);
        $mergeRequests->addColumn('created_at', 'datetime');
        $mergeRequests->addColumn('merged_at', 'datetime', ['notnull' => false]);
        $mergeRequests->addColumn('closed_at', 'datetime', ['notnull' => false]);
        $mergeRequests->addColumn('updated_at', 'datetime');
        $mergeRequests->addColumn('web_url', 'string', ['length' => 500, 'notnull' => false]);
        $mergeRequests->addColumn('merge_status', 'string', ['length' => 64, 'default' => '']);
        $mergeRequests->addColumn('has_conflicts', 'boolean', ['default' => false]);
        $mergeRequests->addColumn('labels', 'text', ['default' => '[]']);
        $mergeRequests->addColumn('head_sha', 'string', ['length' => 64, 'notnull' => false]);
        $mergeRequests->addColumn('target_branch', 'string', ['length' => 255, 'notnull' => false]);
        $mergeRequests->addColumn('source_branch', 'string', ['length' => 255, 'notnull' => false]);
        $mergeRequests->addColumn('commits_behind_target', 'integer', ['notnull' => false]);
        $mergeRequests->setPrimaryKey(['id']);
        $mergeRequests->addIndex(['project_id'], 'idx_merge_requests_project');
        $this->addTableSql($mergeRequests);

        $approvals = new Table('approvals');
        $approvals->addColumn('id', 'integer', ['autoincrement' => true]);
        $approvals->addColumn('merge_request_id', 'integer');
        $approvals->addColumn('user_id', 'integer');
        $approvals->addColumn('created_at', 'datetime');
        $approvals->setPrimaryKey(['id']);
        $approvals->addIndex(['merge_request_id'], 'idx_approvals_merge_request');
        $this->addTableSql($approvals);

        $discussions = new Table('discussions');
        $discussions->addColumn('id', 'integer', ['autoincrement' => true]);
        $discussions->addColumn('merge_request_id', 'integer');
        $discussions->addColumn('user_id', 'integer');
        $discussions->addColumn('created_at', 'datetime');
        $discussions->addColumn('resolved', 'boolean', ['default' => true]);
        $discussions->setPrimaryKey(['id']);
        $discussions->addIndex(['merge_request_id'], 'idx_discussions_merge_request');
        $this->addTableSql($discussions);

        $commits = new Table('commits');
        $commits->addColumn('id', 'integer', ['autoincrement' => true]);
        $commits->addColumn('merge_request_id', 'integer');
        $commits->addColumn('sha', 'string', ['length' => 64]);
        $commits->addColumn('message', 'text', ['notnull' => false]);
        $commits->addColumn('committed_date', 'datetime', ['notnull' => false]);
        $commits->addColumn('current', 'boolean', ['default' => true]);
        $commits->addColumn('additions', 'integer', ['notnull' => false]);
        $commits->addColumn('deletions', 'integer', ['notnull' => false]);
        $commits->setPrimaryKey(['id']);
        $commits->addUniqueIndex(['merge_request_id', 'sha'], 'commits_mr_sha_unique');
        $commits->addIndex(['merge_request_id'], 'idx_commits_merge_request');
        $this->addTableSql($commits);

        $pipelines = new Table('pipelines');
        $pipelines->addColumn('id', 'integer');
        $pipelines->addColumn('merge_request_id', 'integer');
        $pipelines->addColumn('status', 'string', ['length' => 32]);
        $pipelines->addColumn('created_at', 'datetime', ['notnull' => false]);
        $pipelines->addColumn('updated_at', 'datetime', ['notnull' => false]);
        $pipelines->setPrimaryKey(['id']);
        $pipelines->addIndex(['merge_request_id'], 'idx_pipelines_merge_request');
        $this->addTableSql($pipelines);

        $jobs = new Table('jobs');
        $jobs->addColumn('id', 'integer');
        $jobs->addColumn('pipeline_id', 'integer');
        $jobs->addColumn('merge_request_id', 'integer');
        $jobs->addColumn('status', 'string', ['length' => 32]);
        $jobs->setPrimaryKey(['id']);
        $jobs->addIndex(['merge_request_id'], 'idx_jobs_merge_request');
        $jobs->addIndex(['pipeline_id'], 'idx_jobs_pipeline');
        $this->addTableSql($jobs);

        $syncState = new Table('sync_state');
        $syncState->addColumn('key', 'string', ['length' => 120]);
        $syncState->addColumn('value', 'text');
        $syncState->setPrimaryKey(['key']);
        $this->addTableSql($syncState);

        $refreshQueue = new Table('refresh_queue');
        $refreshQueue->addColumn('mr_id', 'integer');
        $refreshQueue->addColumn('is_new', 'boolean', ['default' => false]);
        $refreshQueue->addColumn('state', 'string', ['length' => 32, 'default' => 'queued']);
        $refreshQueue->addColumn('requests_done', 'integer', ['default' => 0]);
        $refreshQueue->addColumn('requests_expected', 'integer', ['default' => 4]);
        $refreshQueue->addColumn('enqueued_at', 'bigint');
        $refreshQueue->setPrimaryKey(['mr_id']);
        $refreshQueue->addIndex(['state'], 'idx_refresh_queue_state');
        $this->addTableSql($refreshQueue);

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
        foreach (self::TABLES_IN_REVERSE as $table) {
            $this->addSql($this->platform->getDropTableSQL($table));
        }
    }

    private function addTableSql(Table $table): void
    {
        foreach ($this->platform->getCreateTableSQL($table) as $sql) {
            $this->addSql($sql);
        }
    }
}
