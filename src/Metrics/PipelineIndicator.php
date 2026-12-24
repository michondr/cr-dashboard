<?php

declare(strict_types=1);

namespace App\Metrics;

use function in_array;
use function is_string;
use function ltrim;
use function preg_replace;
use function rtrim;
use function trim;
use function usort;

/**
 * Metric 12 - pipeline indicator for the MR row, computed from the latest
 * pipeline (highest id) and its jobs.
 */
final class PipelineIndicator
{
    private const RUNNING_STATUSES = [
        'running',
        'pending',
        'created',
        'waiting_for_resource',
        'preparing',
        'scheduled',
    ];

    /**
     * @param list<array{id: int, status: string, web_url?: string|null}> $pipelines
     * @param list<array{pipeline_id: int, status: string}> $jobs
     *
     * @return array{status: string, indicator: string, tint: string|null}
     */
    public static function compute(array $pipelines, array $jobs): array
    {
        $latest = self::latest($pipelines);
        if ($latest === null) {
            return ['status' => '', 'indicator' => 'none', 'tint' => null];
        }

        $status = $latest['status'];

        if (
            $status === 'warning'
            || ($status === 'success' && self::hasJobStatus($jobs, $latest['id'], 'warning'))
        ) {
            return ['status' => 'warning', 'indicator' => 'warning', 'tint' => null];
        }

        $indicator = match (true) {
            $status === 'success' => 'check',
            $status === 'failed' => 'fail',
            $status === 'canceled', $status === 'skipped', $status === 'manual' => 'neutral',
            in_array($status, self::RUNNING_STATUSES, true) => 'spinner',
            default => 'none',
        };

        $tint = $indicator === 'spinner' ? self::spinnerTint($jobs, $latest['id']) : null;

        return ['status' => $status, 'indicator' => $indicator, 'tint' => $tint];
    }

    /**
     * Returns the latest pipeline (highest GitLab id) or null when none exist.
     *
     * @param list<array{id: int, status: string, web_url?: string|null}> $pipelines
     *
     * @return null|array{id: int, status: string, web_url?: string|null}
     */
    public static function latest(array $pipelines): null|array
    {
        if ($pipelines === []) {
            return null;
        }

        usort($pipelines, static fn (array $a, array $b): int => $b['id'] <=> $a['id']);

        return $pipelines[0];
    }

    /**
     * Resolves a direct GitLab pipeline URL. Uses `$storedWebUrl` when persisted,
     * falling back to deriving `<project_url>/-/pipelines/<id>` from `$mrWebUrl`
     * (so already-synced database rows immediately get clickable pipeline links),
     * and finally `<gitlabUrl>/<projectPath>/-/pipelines/<id>` when available.
     */
    public static function deriveUrl(
        null|string $storedWebUrl,
        string $mrWebUrl,
        int $pipelineId,
        string $gitlabUrl = '',
        string $projectPath = '',
    ): null|string {
        if ($pipelineId <= 0) {
            return null;
        }

        if ($storedWebUrl !== null && trim($storedWebUrl) !== '') {
            return trim($storedWebUrl);
        }

        $trimmedMrUrl = trim($mrWebUrl);
        if ($trimmedMrUrl !== '') {
            $projectBase = preg_replace('#/-/merge_requests/\d+.*$#', '', $trimmedMrUrl);
            if (is_string($projectBase) && $projectBase !== '' && $projectBase !== $trimmedMrUrl) {
                return rtrim($projectBase, '/') . '/-/pipelines/' . $pipelineId;
            }
        }

        $trimmedGitlabUrl = rtrim(trim($gitlabUrl), '/');
        $trimmedProjectPath = ltrim(trim($projectPath), '/');
        if ($trimmedGitlabUrl !== '' && $trimmedProjectPath !== '') {
            return $trimmedGitlabUrl . '/' . $trimmedProjectPath . '/-/pipelines/' . $pipelineId;
        }

        return null;
    }

    /**
     * @param list<array{pipeline_id: int, status: string}> $jobs
     */
    private static function hasJobStatus(array $jobs, int $pipelineId, string $targetStatus): bool
    {
        foreach ($jobs as $job) {
            if ($job['pipeline_id'] === $pipelineId && $job['status'] === $targetStatus) {
                return true;
            }
        }

        return false;
    }

    /**
     * @param list<array{pipeline_id: int, status: string}> $jobs
     */
    private static function spinnerTint(array $jobs, int $pipelineId): null|string
    {
        foreach ($jobs as $job) {
            if ($job['pipeline_id'] !== $pipelineId) {
                continue;
            }
            if ($job['status'] === 'failed') {
                return 'fail';
            }
        }

        foreach ($jobs as $job) {
            if ($job['pipeline_id'] !== $pipelineId) {
                continue;
            }
            if ($job['status'] === 'warning') {
                return 'warn';
            }
        }

        return null;
    }
}
