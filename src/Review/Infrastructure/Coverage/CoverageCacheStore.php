<?php

declare(strict_types=1);

namespace App\Review\Infrastructure\Coverage;

use App\Shared\Infrastructure\Persistence\PortableTimestamp;
use Doctrine\DBAL\Connection;
use Doctrine\DBAL\ParameterType;

use function is_array;
use function is_int;
use function is_numeric;
use function is_string;
use function json_decode;
use function json_encode;
use function time;

/**
 * Portable DBAL cache for parsed Cobertura line-coverage maps keyed by
 * `(project_id, commit_sha)`.
 */
final class CoverageCacheStore
{
    public function __construct(private readonly Connection $connection)
    {
    }

    /**
     * @return null|array{
     *   project_id: int,
     *   commit_sha: string,
     *   pipeline_id: null|int,
     *   available: bool,
     *   reason: null|string,
     *   files: array<string, array{lines: array<int, int>, covered: int, uncovered: int}>,
     *   updated_at: int
     * }
     */
    public function find(int $projectId, string $commitSha): null|array
    {
        $row = $this->connection->fetchAssociative(
            'SELECT project_id, commit_sha, pipeline_id, available, reason, coverage_json, updated_at
             FROM mr_coverage_cache
             WHERE project_id = ? AND commit_sha = ?',
            [$projectId, $commitSha],
        );
        if ($row === false) {
            return null;
        }

        return [
            'project_id' => is_numeric($row['project_id'] ?? null) ? (int) $row['project_id'] : $projectId,
            'commit_sha' => is_string($row['commit_sha'] ?? null) ? $row['commit_sha'] : $commitSha,
            'pipeline_id' => is_numeric($row['pipeline_id'] ?? null) ? (int) $row['pipeline_id'] : null,
            'available' => is_numeric($row['available'] ?? null)
                ? ((int) $row['available']) !== 0
                : (bool) ($row['available'] ?? false),
            'reason' => is_string($row['reason'] ?? null) ? $row['reason'] : null,
            'files' => $this->decodeFiles($row['coverage_json'] ?? null),
            'updated_at' => PortableTimestamp::fromStorage($row['updated_at'] ?? null) ?? 0,
        ];
    }

    /**
     * @param array<string, array{lines: array<int, int>, covered: int, uncovered: int}> $files
     */
    public function save(
        int $projectId,
        string $commitSha,
        null|int $pipelineId,
        bool $available,
        null|string $reason,
        array $files,
        null|int $now = null,
    ): void {
        $timestamp = PortableTimestamp::toStorage($now ?? time());
        $encoded = json_encode($files);
        $json = $encoded === false ? '{}' : $encoded;

        $this->connection->executeStatement(
            'INSERT INTO mr_coverage_cache (
                project_id, commit_sha, pipeline_id, available, reason, coverage_json, updated_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT (project_id, commit_sha) DO UPDATE SET
                pipeline_id = excluded.pipeline_id,
                available = excluded.available,
                reason = excluded.reason,
                coverage_json = excluded.coverage_json,
                updated_at = excluded.updated_at',
            [
                $projectId,
                $commitSha,
                $pipelineId,
                $available,
                $reason,
                $json,
                $timestamp,
            ],
            [
                ParameterType::INTEGER,
                ParameterType::STRING,
                ParameterType::INTEGER,
                ParameterType::BOOLEAN,
                ParameterType::STRING,
                ParameterType::STRING,
                ParameterType::STRING,
            ],
        );
    }

    /**
     * @return array<string, array{lines: array<int, int>, covered: int, uncovered: int}>
     */
    private function decodeFiles(mixed $raw): array
    {
        if (!is_string($raw) || $raw === '') {
            return [];
        }
        $decoded = json_decode($raw, true);
        if (!is_array($decoded)) {
            return [];
        }

        $out = [];
        foreach ($decoded as $path => $entry) {
            if (!is_string($path) || !is_array($entry)) {
                continue;
            }
            $rawLines = $entry['lines'] ?? [];
            $lines = [];
            if (is_array($rawLines)) {
                foreach ($rawLines as $lineNo => $hits) {
                    if ((is_int($lineNo) || is_numeric($lineNo)) && is_numeric($hits)) {
                        $lines[(int) $lineNo] = (int) $hits;
                    }
                }
            }
            $out[$path] = [
                'lines' => $lines,
                'covered' => is_numeric($entry['covered'] ?? null) ? (int) $entry['covered'] : 0,
                'uncovered' => is_numeric($entry['uncovered'] ?? null) ? (int) $entry['uncovered'] : 0,
            ];
        }

        return $out;
    }
}
