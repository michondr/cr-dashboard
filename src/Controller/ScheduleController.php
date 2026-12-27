<?php

declare(strict_types=1);

namespace App\Controller;

use App\Review\Infrastructure\Persistence\CronScheduleStore;
use App\Shared\Infrastructure\Persistence\PortableTimestamp;
use InvalidArgumentException;
use Symfony\Component\HttpFoundation\JsonResponse;
use Symfony\Component\HttpFoundation\Request;
use Symfony\Component\Mercure\HubInterface;
use Symfony\Component\Mercure\Update;
use Symfony\Component\Routing\Attribute\Route;
use Throwable;

use function array_map;
use function is_array;
use function is_bool;
use function is_string;
use function json_decode;
use function json_encode;
use function time;

/**
 * Live DB-backed cron schedule configuration for `nightly_sync` and `rank_users`.
 */
final class ScheduleController
{
    public function __construct(
        private readonly CronScheduleStore $store,
        private readonly null|HubInterface $hub = null,
    ) {
    }

    #[Route('/api/schedules', name: 'api_schedules_list', methods: ['GET'])]
    public function list(): JsonResponse
    {
        $now = time();
        $jobs = array_map(
            fn (array $job): array => $this->serializeJob($job),
            $this->store->all($now),
        );

        return new JsonResponse(['schedules' => $jobs]);
    }

    #[Route('/api/schedules/dismiss-errors', name: 'api_schedules_dismiss_all_errors', methods: ['POST'])]
    public function dismissAllErrors(): JsonResponse
    {
        $now = time();
        $dismissed = $this->store->dismissAllErrors($now);
        $this->publishDismissed(null, $now);

        $jobs = array_map(
            fn (array $job): array => $this->serializeJob($job),
            $this->store->all($now),
        );

        return new JsonResponse([
            'ok' => true,
            'dismissed_count' => $dismissed,
            'schedules' => $jobs,
        ]);
    }

    #[Route(
        '/api/schedules/{jobKey}/dismiss-error',
        name: 'api_schedules_dismiss_error',
        methods: ['POST'],
        requirements: ['jobKey' => '[a-z_]+'],
    )]
    public function dismissError(string $jobKey): JsonResponse
    {
        $now = time();
        $saved = $this->store->dismissError($jobKey, $now);
        if ($saved === null) {
            return new JsonResponse(['ok' => false, 'error' => 'Unknown schedule job: ' . $jobKey], 404);
        }

        $this->publishDismissed($jobKey, $now);

        return new JsonResponse([
            'ok' => true,
            'schedule' => $this->serializeJob($saved),
        ]);
    }

    #[Route(
        '/api/schedules/{jobKey}',
        name: 'api_schedules_update',
        methods: ['PUT'],
        requirements: ['jobKey' => '[a-z_]+'],
    )]
    public function update(string $jobKey, Request $request): JsonResponse
    {
        $decoded = json_decode($request->getContent(), true);
        if (!is_array($decoded)) {
            return new JsonResponse(['error' => 'Invalid JSON payload.'], 400);
        }

        $existing = $this->store->find($jobKey);
        if ($existing === null) {
            return new JsonResponse(['error' => 'Unknown schedule job: ' . $jobKey], 404);
        }

        $expression = is_string($decoded['cron_expression'] ?? null)
            ? $decoded['cron_expression']
            : $existing['cron_expression'];
        $enabled = is_bool($decoded['enabled'] ?? null)
            ? $decoded['enabled']
            : $existing['enabled'];

        try {
            $saved = $this->store->save($jobKey, $expression, $enabled, time());
        } catch (InvalidArgumentException $e) {
            return new JsonResponse(['error' => $e->getMessage()], 422);
        }

        return new JsonResponse(['schedule' => $this->serializeJob($saved)]);
    }

    private function publishDismissed(null|string $jobKey, int $now): void
    {
        if ($this->hub === null) {
            return;
        }
        try {
            $this->hub->publish(new Update(
                'system',
                (string) json_encode([
                    'type' => 'cron_error_dismissed',
                    'job_key' => $jobKey,
                    'dismissed_at' => PortableTimestamp::toIso($now),
                ]),
            ));
        } catch (Throwable) {
        }
    }

    /**
     * @param array{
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
     * } $job
     *
     * @return array<string, mixed>
     */
    private function serializeJob(array $job): array
    {
        return [
            'job_key' => $job['job_key'],
            'title' => $job['title'],
            'command' => $job['command'],
            'cron_expression' => $job['cron_expression'],
            'enabled' => $job['enabled'],
            'description' => $job['description'],
            'last_run_at' => PortableTimestamp::toIso($job['last_run_at']),
            'last_status' => $job['last_status'],
            'last_error' => $job['last_error'],
            'error_dismissed_at' => PortableTimestamp::toIso($job['error_dismissed_at']),
            'has_active_error' => $job['has_active_error'],
            'next_run_at' => PortableTimestamp::toIso($job['next_run_at']),
            'updated_at' => PortableTimestamp::toIso($job['updated_at']),
        ];
    }
}
