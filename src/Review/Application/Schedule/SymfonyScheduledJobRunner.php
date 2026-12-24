<?php

declare(strict_types=1);

namespace App\Review\Application\Schedule;

use App\Review\Application\Sync\Synchronizer;
use App\Review\Infrastructure\Persistence\CronScheduleStore;
use App\Review\Infrastructure\Slack\SlackNotifier;
use InvalidArgumentException;

/**
 * Default runtime job runner invoked by `app:scheduler` for DB-configured cron
 * jobs.
 */
final class SymfonyScheduledJobRunner implements ScheduledJobRunnerInterface
{
    public function __construct(
        private readonly Synchronizer $synchronizer,
        private readonly SlackNotifier $slackNotifier,
    ) {
    }

    public function run(string $jobKey, int $now): void
    {
        if ($jobKey === CronScheduleStore::JOB_NIGHTLY_SYNC) {
            $this->synchronizer->refreshOpen($now);
            $this->slackNotifier->notify($now);

            return;
        }

        if ($jobKey === CronScheduleStore::JOB_RANK_USERS) {
            $this->synchronizer->rankUsers($now);

            return;
        }

        throw new InvalidArgumentException('Unknown scheduled job: ' . $jobKey);
    }
}
