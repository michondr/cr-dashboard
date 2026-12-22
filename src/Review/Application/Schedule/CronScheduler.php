<?php

declare(strict_types=1);

namespace App\Review\Application\Schedule;

use App\Review\Application\Sync\SyncLockedException;
use App\Review\Infrastructure\GitLab\GitLabHealthService;
use App\Review\Infrastructure\Persistence\CronScheduleStore;
use App\Shared\Infrastructure\Persistence\PortableTimestamp;
use DateTimeImmutable;
use DateTimeZone;
use Symfony\Component\Mercure\HubInterface;
use Symfony\Component\Mercure\Update;
use Throwable;

use function intdiv;
use function json_encode;

/**
 * Evaluates DB-stored cron schedules live on every tick without requiring a
 * container restart. Captures GitLab/VPN failures cleanly without crashing the
 * scheduler loop and notifies online users via Mercure SSE.
 */
final class CronScheduler
{
    public const STATUS_OK = 'ok';
    public const STATUS_SKIPPED = 'skipped';
    public const STATUS_VPN_FAILED = 'vpn_failed';
    public const STATUS_FAILED = 'failed';

    public function __construct(
        private readonly CronScheduleStore $store,
        private readonly ScheduledJobRunnerInterface $runner,
        private readonly GitLabHealthService $healthService,
        private readonly HubInterface $hub,
    ) {
    }

    /**
     * Evaluates all scheduled jobs at epoch `$now` and runs any that are due.
     *
     * @return list<array{job_key: string, status: string, error: null|string, vpn_down: bool}>
     */
    public function tick(int $now): array
    {
        $utcNow = (new DateTimeImmutable('@' . $now))->setTimezone(new DateTimeZone('UTC'));
        $currentMinute = intdiv($now, 60);
        $outcomes = [];

        foreach ($this->store->all($now) as $job) {
            if (!$job['enabled']) {
                continue;
            }

            if ($job['last_run_at'] !== null && intdiv($job['last_run_at'], 60) === $currentMinute) {
                continue;
            }

            $expr = CronExpression::parse($job['cron_expression']);
            if (!$expr->isDue($utcNow)) {
                continue;
            }

            $nextRun = $expr->nextRunEpoch($now);
            $jobKey = $job['job_key'];

            try {
                $this->runner->run($jobKey, $now);
                $this->store->recordRun($jobKey, self::STATUS_OK, null, $now, $nextRun);
                $this->healthService->reportSuccess($now);
                $this->publishDataSyncComplete($jobKey, $now);
                $outcomes[] = [
                    'job_key' => $jobKey,
                    'status' => self::STATUS_OK,
                    'error' => null,
                    'vpn_down' => false,
                ];
            } catch (SyncLockedException) {
                $msg = 'Skipped because another sync was already running.';
                $this->store->recordRun($jobKey, self::STATUS_SKIPPED, $msg, $now, $nextRun);
                $outcomes[] = [
                    'job_key' => $jobKey,
                    'status' => self::STATUS_SKIPPED,
                    'error' => $msg,
                    'vpn_down' => false,
                ];
            } catch (Throwable $e) {
                $classified = $this->healthService->reportFailure($e, $now, 'cron:' . $jobKey);
                $status = $classified['vpn_down'] ? self::STATUS_VPN_FAILED : self::STATUS_FAILED;
                $errDetail = $classified['error'] ?? $e->getMessage();
                $reason = $classified['vpn_down']
                    ? 'Scheduled cron failed because GitLab/VPN was unreachable: ' . $errDetail
                    : $e->getMessage();

                $this->store->recordRun($jobKey, $status, $reason, $now, $nextRun);
                $this->publishCronFailure($job, $reason, $classified['vpn_down'], $now);

                $outcomes[] = [
                    'job_key' => $jobKey,
                    'status' => $status,
                    'error' => $reason,
                    'vpn_down' => $classified['vpn_down'],
                ];
            }
        }

        return $outcomes;
    }

    private function publishDataSyncComplete(string $jobKey, int $now): void
    {
        try {
            $this->hub->publish(new Update(
                'data',
                (string) json_encode([
                    'type' => 'sync_complete',
                    'source' => 'cron',
                    'job_key' => $jobKey,
                    'completed_at' => PortableTimestamp::toIso($now),
                ]),
            ));
        } catch (Throwable) {
        }
    }

    /**
     * @param array{
     *   job_key: string,
     *   title: string,
     *   cron_expression: string
     * } $job
     */
    private function publishCronFailure(array $job, string $reason, bool $vpnDown, int $now): void
    {
        try {
            $this->hub->publish(new Update(
                'system',
                (string) json_encode([
                    'type' => 'cron_failed',
                    'job_key' => $job['job_key'],
                    'title' => $job['title'],
                    'cron_expression' => $job['cron_expression'],
                    'occurred_at' => PortableTimestamp::toIso($now),
                    'reason' => $reason,
                    'vpn_down' => $vpnDown,
                ]),
            ));
        } catch (Throwable) {
        }
    }
}
