<?php

declare(strict_types=1);

namespace App\Review\Infrastructure\Coverage;

use App\Review\Infrastructure\GitLab\GitLabClientInterface;
use App\Review\Infrastructure\GitLab\GitLabConnectivityClassifier;
use App\Review\Infrastructure\GitLab\GitLabException;
use App\Review\Infrastructure\GitLab\GitLabHealthService;

use function array_values;
use function explode;
use function implode;
use function in_array;
use function is_array;
use function is_int;
use function is_numeric;
use function is_string;
use function ltrim;
use function rawurlencode;
use function sprintf;
use function str_contains;
use function str_ends_with;
use function strtolower;
use function time;
use function usort;

/**
 * Acquires Cobertura XML line coverage for an MR's head commit from the latest
 * GitLab pipeline, parses line hit counts, and caches results per
 * `(project_id, commit_sha)`. Never fails silently: unavailable coverage always
 * returns `{ available: false, reason: '...' }`.
 */
final class CoverageService
{
    private const RUNNING_STATUSES = [
        'running',
        'pending',
        'created',
        'waiting_for_resource',
        'preparing',
        'scheduled',
    ];

    public function __construct(
        private readonly GitLabClientInterface $client,
        private readonly CoverageCacheStore $cache,
        private readonly null|GitLabHealthService $healthService = null,
    ) {
    }

    /**
     * @return array{
     *   available: bool,
     *   commit_sha: string,
     *   pipeline_id: null|int,
     *   reason: null|string,
     *   files: array<string, array{lines: array<int, int>, covered: int, uncovered: int}>,
     *   cached: bool,
     *   vpn_down: bool
     * }
     */
    public function getForMergeRequest(
        int $projectId,
        int $iid,
        string $commitSha,
        bool $forceRefresh = false,
        null|int $now = null,
    ): array {
        $clock = $now ?? time();

        $cached = $forceRefresh ? null : $this->cache->find($projectId, $commitSha);
        if ($cached !== null && $cached['available']) {
            return [
                'available' => true,
                'commit_sha' => $commitSha,
                'pipeline_id' => $cached['pipeline_id'],
                'reason' => $cached['reason'],
                'files' => $cached['files'],
                'cached' => true,
                'vpn_down' => false,
            ];
        }

        try {
            $pipelines = $this->client->pipelines($projectId, $iid);
        } catch (GitLabException $e) {
            return $this->handleGitLabException($commitSha, null, $e, $clock);
        }

        if ($pipelines === []) {
            // Never permanently cache "no pipeline yet" — a pipeline may be created right after push
            return $this->unavailable($commitSha, null, 'No pipeline found for this merge request.');
        }

        $latest = $this->selectLatestPipeline($pipelines, $commitSha);
        $pipelineId = $this->intVal($latest['id'] ?? null);
        $status = is_string($latest['status'] ?? null) ? strtolower($latest['status']) : '';

        if ($pipelineId <= 0) {
            $reason = 'Latest pipeline metadata is missing a valid pipeline ID.';

            return $this->unavailable($commitSha, null, $reason);
        }

        $isRunning = in_array($status, self::RUNNING_STATUSES, true);

        // Reuse negative cache ONLY for the exact same finished pipeline ID when not forced
        if (
            !$forceRefresh
            && !$isRunning
            && $cached !== null
            && $cached['pipeline_id'] === $pipelineId
        ) {
            return [
                'available' => false,
                'commit_sha' => $commitSha,
                'pipeline_id' => $cached['pipeline_id'],
                'reason' => $cached['reason'],
                'files' => [],
                'cached' => true,
                'vpn_down' => false,
            ];
        }

        try {
            $jobs = $this->client->jobs($projectId, $pipelineId);
        } catch (GitLabException $e) {
            if ($isRunning) {
                return $this->unavailable(
                    $commitSha,
                    $pipelineId,
                    sprintf('Latest pipeline (#%d) is still %s.', $pipelineId, $status),
                );
            }

            return $this->handleGitLabException($commitSha, $pipelineId, $e, $clock);
        }

        $candidates = $this->findCoberturaCandidates($jobs);
        if ($candidates === []) {
            if ($isRunning) {
                // Never cache unavailable while pipeline is still running
                return $this->unavailable(
                    $commitSha,
                    $pipelineId,
                    sprintf('Latest pipeline (#%d) is still %s.', $pipelineId, $status),
                );
            }

            $reason = sprintf('No Cobertura XML artifact was found in the latest pipeline (#%d).', $pipelineId);
            $this->cache->save($projectId, $commitSha, $pipelineId, false, $reason, [], $clock);

            return $this->unavailable($commitSha, $pipelineId, $reason);
        }

        $lastDownloadReason = '';
        foreach ($candidates as $candidate) {
            $jobId = $candidate['job_id'];
            $artifactPath = $candidate['artifact_path'];
            $fileType = $candidate['file_type'];

            $attempts = [];
            if ($fileType === 'cobertura') {
                $attempts[] = [
                    'path' => sprintf('projects/%d/jobs/%d/artifacts', $projectId, $jobId),
                    'query' => ['file_type' => 'cobertura'],
                ];
            }
            $attempts[] = [
                'path' => sprintf(
                    'projects/%d/jobs/%d/artifacts/%s',
                    $projectId,
                    $jobId,
                    $this->encodeArtifactPath($artifactPath),
                ),
                'query' => [],
            ];

            foreach ($attempts as $attempt) {
                $probe = $this->client->rawGet($attempt['path'], $attempt['query']);
                $httpStatus = $probe['status'];
                if ($httpStatus >= 200 && $httpStatus < 300) {
                    $this->healthService?->reportSuccess($clock);
                    $parsed = CoberturaParser::parse($probe['body']);
                    if ($parsed === null) {
                        $lastDownloadReason = sprintf(
                            'Failed to parse Cobertura XML from job #%d (%s).',
                            $jobId,
                            $artifactPath,
                        );
                        continue;
                    }

                    $this->cache->save($projectId, $commitSha, $pipelineId, true, null, $parsed, $clock);

                    return [
                        'available' => true,
                        'commit_sha' => $commitSha,
                        'pipeline_id' => $pipelineId,
                        'reason' => null,
                        'files' => $parsed,
                        'cached' => false,
                        'vpn_down' => false,
                    ];
                }

                $classified = GitLabConnectivityClassifier::classifyResponse($httpStatus, $probe['body']);
                if ($classified['vpn_down']) {
                    $exc = $httpStatus === 0
                        ? GitLabException::transportError($classified['error'] ?? 'GitLab unreachable.')
                        : GitLabException::httpError($httpStatus, $classified['error'] ?? 'GitLab HTTP error.');
                    $this->healthService?->reportFailure($exc, $clock, 'coverage');

                    return $this->unavailable(
                        $commitSha,
                        $pipelineId,
                        sprintf('Failed to download coverage report (GitLab unreachable / HTTP %d).', $httpStatus),
                        true,
                    );
                }

                $lastDownloadReason = sprintf(
                    'Failed to download Cobertura artifact "%s" from job #%d (HTTP %d).',
                    $artifactPath,
                    $jobId,
                    $httpStatus,
                );
            }
        }

        if ($isRunning) {
            // Coverage job artifact may still be uploading while pipeline is running — never cache negative!
            return $this->unavailable(
                $commitSha,
                $pipelineId,
                sprintf('Latest pipeline (#%d) is still %s.', $pipelineId, $status),
            );
        }

        $reason = $lastDownloadReason !== ''
            ? $lastDownloadReason
            : sprintf('No Cobertura XML artifact was found in the latest pipeline (#%d).', $pipelineId);
        $this->cache->save($projectId, $commitSha, $pipelineId, false, $reason, [], $clock);

        return $this->unavailable($commitSha, $pipelineId, $reason);
    }

    /**
     * @param list<array<string, mixed>> $pipelines
     *
     * @return array<string, mixed>
     */
    private function selectLatestPipeline(array $pipelines, string $commitSha): array
    {
        $sorted = array_values($pipelines);
        usort(
            $sorted,
            fn (array $a, array $b): int => $this->intVal($b['id'] ?? null) <=> $this->intVal($a['id'] ?? null),
        );

        foreach ($sorted as $pipeline) {
            if (is_string($pipeline['sha'] ?? null) && $pipeline['sha'] === $commitSha) {
                return $pipeline;
            }
        }

        return $sorted[0];
    }

    /**
     * Locates pipeline jobs with Cobertura XML artifacts.
     *
     * @param list<array<string, mixed>> $jobs
     *
     * @return list<array{job_id: int, artifact_path: string, file_type: string}>
     */
    private function findCoberturaCandidates(array $jobs): array
    {
        $candidates = [];
        foreach ($jobs as $job) {
            $jobId = $this->intVal($job['id'] ?? null);
            if ($jobId <= 0) {
                continue;
            }

            $artifacts = $job['artifacts'] ?? null;
            if (is_array($artifacts)) {
                foreach ($artifacts as $artifact) {
                    if (!is_array($artifact)) {
                        continue;
                    }
                    $fileType = is_string($artifact['file_type'] ?? null)
                        ? strtolower($artifact['file_type'])
                        : '';
                    $filename = is_string($artifact['filename'] ?? null) ? $artifact['filename'] : '';
                    $lowerName = strtolower($filename);
                    if (
                        $fileType === 'cobertura'
                        || str_contains($lowerName, 'cobertura')
                        || (str_contains($lowerName, 'coverage') && str_ends_with($lowerName, '.xml'))
                    ) {
                        $candidates[] = [
                            'job_id' => $jobId,
                            'artifact_path' => $filename !== '' ? $filename : 'cobertura.xml',
                            'file_type' => $fileType,
                        ];
                    }
                }
            }
        }

        return $candidates;
    }

    private function encodeArtifactPath(string $path): string
    {
        $parts = explode('/', ltrim($path, '/'));
        $encoded = [];
        foreach ($parts as $part) {
            $encoded[] = rawurlencode($part);
        }

        return implode('/', $encoded);
    }

    /**
     * @return array{
     *   available: bool,
     *   commit_sha: string,
     *   pipeline_id: null|int,
     *   reason: null|string,
     *   files: array<string, array{lines: array<int, int>, covered: int, uncovered: int}>,
     *   cached: bool,
     *   vpn_down: bool
     * }
     */
    private function handleGitLabException(
        string $commitSha,
        null|int $pipelineId,
        GitLabException $e,
        int $now,
    ): array {
        $classified = GitLabConnectivityClassifier::classifyThrowable($e);
        if ($classified['vpn_down']) {
            $this->healthService?->reportFailure($e, $now, 'coverage');
        }

        return $this->unavailable(
            $commitSha,
            $pipelineId,
            sprintf('Unable to acquire coverage from GitLab: %s', $classified['error'] ?? $e->getMessage()),
            $classified['vpn_down'],
        );
    }

    /**
     * @return array{
     *   available: bool,
     *   commit_sha: string,
     *   pipeline_id: null|int,
     *   reason: null|string,
     *   files: array<string, array{lines: array<int, int>, covered: int, uncovered: int}>,
     *   cached: bool,
     *   vpn_down: bool
     * }
     */
    private function unavailable(
        string $commitSha,
        null|int $pipelineId,
        string $reason,
        bool $vpnDown = false,
    ): array {
        return [
            'available' => false,
            'commit_sha' => $commitSha,
            'pipeline_id' => $pipelineId,
            'reason' => $reason,
            'files' => [],
            'cached' => false,
            'vpn_down' => $vpnDown,
        ];
    }

    private function intVal(mixed $value): int
    {
        if (is_int($value)) {
            return $value;
        }
        if (is_numeric($value)) {
            return (int) $value;
        }

        return 0;
    }
}
