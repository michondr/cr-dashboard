<?php

declare(strict_types=1);

namespace App\Review\Application\Schedule;

/**
 * Executes a scheduled job by key (`nightly_sync` or `rank_users`). Separated
 * behind an interface so CronScheduler can be tested deterministically.
 */
interface ScheduledJobRunnerInterface
{
    public function run(string $jobKey, int $now): void;
}
