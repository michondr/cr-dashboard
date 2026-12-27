<?php

declare(strict_types=1);

namespace App\Review\Infrastructure\Persistence;

use App\Review\Application\Schedule\CronExpression;
use App\Shared\Infrastructure\Persistence\PortableTimestamp;
use Doctrine\DBAL\Connection;
use Doctrine\DBAL\Exception\TableNotFoundException;
use Doctrine\DBAL\ParameterType;
use InvalidArgumentException;

use function array_key_exists;
use function in_array;
use function is_bool;
use function is_int;
use function is_string;
use function time;

/**
 * Portable DBAL store for `cron_schedules`. Falls back to the default job
 * definitions when no row exists in the DB yet so fresh installations work
 * immediately and edits in Settings take effect live without restarts.
 */
final class CronScheduleStore
{
    public const JOB_NIGHTLY_SYNC = 'nightly_sync';
    public const JOB_RANK_USERS = 'rank_users';

    /**
     * @var array<string, array{title: string, command: string, default_expression: string}>
     */
    public const DEFINITIONS = [
        self::JOB_NIGHTLY_SYNC => [
            'title' => 'Nightly Open-MR Sync & Retention',
            'command' => 'app:sync --refresh-open --notify-slack',
            'default_expression' => '0 3 * * *',
        ],
        self::JOB_RANK_USERS => [
            'title' => 'Daily User Ranking',
            'command' => 'app:rank-users',
            'default_expression' => '33 4 * * *',
        ],
    ];

    public function __construct(private readonly Connection $connection)
    {
    }

    /**
     * @return list<array{
     *   job_key: string,
     *   title: string,
     *   command: string,
     *   cron_expression: string,
     *   enabled: bool,
     *   description: string,
     *   last_run_at: null|int,
     *   last_status: null|string,
     *   last_error: null|string,
     *   error_dismissed_at: null|int,
     *   has_active_error: bool,
     *   next_run_at: null|int,
     *   updated_at: null|int
     * }>
     */
    public function all(null|int $now = null): array
    {
        $at = $now ?? time();
        $rowsByKey = [];
        try {
            foreach ($this->connection->fetchAllAssociative('SELECT * FROM cron_schedules') as $row) {
                $key = $row['job_key'] ?? null;
                if (is_string($key)) {
                    $rowsByKey[$key] = $row;
                }
            }
        } catch (TableNotFoundException) {
            $rowsByKey = [];
        }

        $result = [];
        foreach (self::DEFINITIONS as $jobKey => $def) {
            $result[] = $this->hydrate($jobKey, $def, $rowsByKey[$jobKey] ?? null, $at);
        }

        return $result;
    }

    /**
     * @return null|array{
     *   job_key: string,
     *   title: string,
     *   command: string,
     *   cron_expression: string,
     *   enabled: bool,
     *   description: string,
     *   last_run_at: null|int,
     *   last_status: null|string,
     *   last_error: null|string,
     *   error_dismissed_at: null|int,
     *   has_active_error: bool,
     *   next_run_at: null|int,
     *   updated_at: null|int
     * }
     */
    public function find(string $jobKey, null|int $now = null): null|array
    {
        if (!array_key_exists($jobKey, self::DEFINITIONS)) {
            return null;
        }

        $at = $now ?? time();
        $row = null;
        try {
            $fetched = $this->connection->fetchAssociative(
                'SELECT * FROM cron_schedules WHERE job_key = ?',
                [$jobKey],
            );
            $row = $fetched === false ? null : $fetched;
        } catch (TableNotFoundException) {
            $row = null;
        }

        return $this->hydrate($jobKey, self::DEFINITIONS[$jobKey], $row, $at);
    }

    /**
     * Validates and saves a job's cron expression & enabled flag, immediately
     * recalculating `next_run_at`.
     *
     * @return array{
     *   job_key: string,
     *   title: string,
     *   command: string,
     *   cron_expression: string,
     *   enabled: bool,
     *   description: string,
     *   last_run_at: null|int,
     *   last_status: null|string,
     *   last_error: null|string,
     *   error_dismissed_at: null|int,
     *   has_active_error: bool,
     *   next_run_at: null|int,
     *   updated_at: null|int
     * }
     */
    public function save(string $jobKey, string $cronExpression, bool $enabled, null|int $now = null): array
    {
        if (!array_key_exists($jobKey, self::DEFINITIONS)) {
            throw new InvalidArgumentException('Unknown cron job: ' . $jobKey);
        }

        $parsed = CronExpression::parse($cronExpression);
        $at = $now ?? time();
        $nextRun = $enabled ? $parsed->nextRunEpoch($at) : null;
        $updatedAt = PortableTimestamp::toStorage($at);
        $nextRunStorage = PortableTimestamp::toNullableStorage($nextRun);

        $updated = $this->connection->executeStatement(
            'UPDATE cron_schedules
             SET cron_expression = ?, enabled = ?, next_run_at = ?, updated_at = ?
             WHERE job_key = ?',
            [$parsed->expression(), $enabled, $nextRunStorage, $updatedAt, $jobKey],
            [
                ParameterType::STRING,
                ParameterType::BOOLEAN,
                ParameterType::STRING,
                ParameterType::STRING,
                ParameterType::STRING,
            ],
        );

        if ($updated === 0) {
            $this->connection->insert(
                'cron_schedules',
                [
                    'job_key' => $jobKey,
                    'cron_expression' => $parsed->expression(),
                    'enabled' => $enabled,
                    'last_run_at' => null,
                    'last_status' => null,
                    'last_error' => null,
                    'next_run_at' => $nextRunStorage,
                    'updated_at' => $updatedAt,
                ],
                [
                    'job_key' => ParameterType::STRING,
                    'cron_expression' => ParameterType::STRING,
                    'enabled' => ParameterType::BOOLEAN,
                    'last_run_at' => ParameterType::STRING,
                    'last_status' => ParameterType::STRING,
                    'last_error' => ParameterType::STRING,
                    'next_run_at' => ParameterType::STRING,
                    'updated_at' => ParameterType::STRING,
                ],
            );
        }

        $saved = $this->find($jobKey, $at);
        if ($saved === null) {
            throw new InvalidArgumentException('Failed to reload saved schedule: ' . $jobKey);
        }

        return $saved;
    }

    public function recordRun(
        string $jobKey,
        string $status,
        null|string $error,
        int $ranAt,
        null|int $nextRunAt,
    ): void {
        if (!array_key_exists($jobKey, self::DEFINITIONS)) {
            return;
        }

        $ranAtStorage = PortableTimestamp::toStorage($ranAt);
        $nextRunStorage = PortableTimestamp::toNullableStorage($nextRunAt);

        $updated = $this->connection->executeStatement(
            'UPDATE cron_schedules
             SET last_run_at = ?, last_status = ?, last_error = ?, error_dismissed_at = NULL,
                 next_run_at = ?, updated_at = ?
             WHERE job_key = ?',
            [$ranAtStorage, $status, $error, $nextRunStorage, $ranAtStorage, $jobKey],
        );

        if ($updated === 0) {
            $def = self::DEFINITIONS[$jobKey];
            $this->connection->insert(
                'cron_schedules',
                [
                    'job_key' => $jobKey,
                    'cron_expression' => $def['default_expression'],
                    'enabled' => true,
                    'last_run_at' => $ranAtStorage,
                    'last_status' => $status,
                    'last_error' => $error,
                    'error_dismissed_at' => null,
                    'next_run_at' => $nextRunStorage,
                    'updated_at' => $ranAtStorage,
                ],
                [
                    'job_key' => ParameterType::STRING,
                    'cron_expression' => ParameterType::STRING,
                    'enabled' => ParameterType::BOOLEAN,
                    'last_run_at' => ParameterType::STRING,
                    'last_status' => ParameterType::STRING,
                    'last_error' => ParameterType::STRING,
                    'error_dismissed_at' => ParameterType::STRING,
                    'next_run_at' => ParameterType::STRING,
                    'updated_at' => ParameterType::STRING,
                ],
            );
        }
    }

    /**
     * Permanently dismisses the current error notification for a specific job
     * by recording `error_dismissed_at` and clearing `last_error`. A subsequent
     * failed run via {@see self::recordRun()} resets `error_dismissed_at` to
     * NULL so future failures still notify users cleanly.
     *
     * @return null|array{
     *   job_key: string,
     *   title: string,
     *   command: string,
     *   cron_expression: string,
     *   enabled: bool,
     *   description: string,
     *   last_run_at: null|int,
     *   last_status: null|string,
     *   last_error: null|string,
     *   error_dismissed_at: null|int,
     *   has_active_error: bool,
     *   next_run_at: null|int,
     *   updated_at: null|int
     * }
     */
    public function dismissError(string $jobKey, null|int $now = null): null|array
    {
        if (!array_key_exists($jobKey, self::DEFINITIONS)) {
            return null;
        }

        $at = $now ?? time();
        $atStorage = PortableTimestamp::toStorage($at);
        try {
            $this->connection->executeStatement(
                'UPDATE cron_schedules
                 SET last_error = NULL, error_dismissed_at = ?, updated_at = ?
                 WHERE job_key = ?',
                [$atStorage, $atStorage, $jobKey],
            );
        } catch (TableNotFoundException) {
            // Fresh DB before migrations
        }

        return $this->find($jobKey, $at);
    }

    /**
     * Dismisses all active cron failure alerts across all jobs and returns the
     * number of updated rows.
     */
    public function dismissAllErrors(null|int $now = null): int
    {
        $at = $now ?? time();
        $atStorage = PortableTimestamp::toStorage($at);
        try {
            return (int) $this->connection->executeStatement(
                "UPDATE cron_schedules
                 SET last_error = NULL, error_dismissed_at = ?, updated_at = ?
                 WHERE error_dismissed_at IS NULL
                   AND (last_error IS NOT NULL OR last_status IN ('vpn_failed', 'failed'))",
                [$atStorage, $atStorage],
            );
        } catch (TableNotFoundException) {
            return 0;
        }
    }

    /**
     * @param array{title: string, command: string, default_expression: string} $def
     * @param null|array<string, mixed> $row
     *
     * @return array{
     *   job_key: string,
     *   title: string,
     *   command: string,
     *   cron_expression: string,
     *   enabled: bool,
     *   description: string,
     *   last_run_at: null|int,
     *   last_status: null|string,
     *   last_error: null|string,
     *   error_dismissed_at: null|int,
     *   has_active_error: bool,
     *   next_run_at: null|int,
     *   updated_at: null|int
     * }
     */
    private function hydrate(string $jobKey, array $def, null|array $row, int $now): array
    {
        $exprRaw = $row !== null && is_string($row['cron_expression'] ?? null)
            ? $row['cron_expression']
            : $def['default_expression'];

        $enabled = true;
        if ($row !== null && array_key_exists('enabled', $row)) {
            $rawEnabled = $row['enabled'];
            $enabled = is_bool($rawEnabled)
                ? $rawEnabled
                : (is_int($rawEnabled)
                    ? $rawEnabled !== 0
                    : (is_string($rawEnabled) && $rawEnabled !== '0' && $rawEnabled !== 'f' && $rawEnabled !== ''));
        }

        $parsed = CronExpression::parse($exprRaw);
        $storedNext = $row !== null ? PortableTimestamp::fromStorage($row['next_run_at'] ?? null) : null;
        $nextRun = $enabled ? ($storedNext ?? $parsed->nextRunEpoch($now)) : null;
        $lastRunAt = $row !== null ? PortableTimestamp::fromStorage($row['last_run_at'] ?? null) : null;
        $lastStatus = $row !== null && is_string($row['last_status'] ?? null) ? $row['last_status'] : null;
        $lastError = $row !== null && is_string($row['last_error'] ?? null) ? $row['last_error'] : null;
        $errorDismissedAt = $row !== null ? PortableTimestamp::fromStorage($row['error_dismissed_at'] ?? null) : null;
        $isFailureStatus = in_array($lastStatus, ['vpn_failed', 'failed'], true);
        $hasActiveError = $isFailureStatus
            && ($errorDismissedAt === null || ($lastRunAt !== null && $errorDismissedAt < $lastRunAt));

        return [
            'job_key' => $jobKey,
            'title' => $def['title'],
            'command' => $def['command'],
            'cron_expression' => $parsed->expression(),
            'enabled' => $enabled,
            'description' => $parsed->describe(),
            'last_run_at' => $lastRunAt,
            'last_status' => $lastStatus,
            'last_error' => $lastError,
            'error_dismissed_at' => $errorDismissedAt,
            'has_active_error' => $hasActiveError,
            'next_run_at' => $nextRun,
            'updated_at' => $row !== null ? PortableTimestamp::fromStorage($row['updated_at'] ?? null) : null,
        ];
    }
}
