<?php

declare(strict_types=1);

namespace App\Controller;

use App\Review\Infrastructure\Persistence\CronScheduleStore;
use App\Shared\Infrastructure\Persistence\PortableTimestamp;
use InvalidArgumentException;
use Symfony\Component\HttpFoundation\JsonResponse;
use Symfony\Component\HttpFoundation\Request;
use Symfony\Component\Routing\Attribute\Route;

use function array_map;
use function is_array;
use function is_bool;
use function is_string;
use function json_decode;
use function time;

/**
 * Live DB-backed cron schedule configuration for `nightly_sync` and `rank_users`.
 */
final class ScheduleController
{
    public function __construct(private readonly CronScheduleStore $store)
    {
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

    #[Route('/api/schedules/{jobKey}', name: 'api_schedules_update', methods: ['PUT'])]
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
            'next_run_at' => PortableTimestamp::toIso($job['next_run_at']),
            'updated_at' => PortableTimestamp::toIso($job['updated_at']),
        ];
    }
}
