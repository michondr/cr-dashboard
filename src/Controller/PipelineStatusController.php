<?php

declare(strict_types=1);

namespace App\Controller;

use App\Metrics\PipelineIndicator;
use App\ReadModel\DatasetRepository;
use App\Review\Domain\MergeRequest\MergeRequestRepository;
use App\Review\Domain\Pipeline\PipelineRepository;
use App\Review\Infrastructure\GitLab\GitLabClientInterface;
use App\Review\Infrastructure\GitLab\GitLabConnectivityClassifier;
use App\Review\Infrastructure\GitLab\GitLabException;
use App\Review\Infrastructure\GitLab\GitLabHealthService;
use Symfony\Component\HttpFoundation\JsonResponse;
use Symfony\Component\Mercure\HubInterface;
use Symfony\Component\Mercure\Update;
use Symfony\Component\Routing\Attribute\Route;
use Throwable;

use function in_array;
use function is_array;
use function is_bool;
use function is_numeric;
use function is_string;
use function json_encode;
use function strtotime;
use function time;
use function trim;
use function usort;

/**
 * Lightweight single-MR live pipeline status refresh endpoint used by the open
 * CR Viewer while a pipeline is in progress (`running` / `pending` / `created`).
 *
 * Refreshes the MR's latest pipeline + jobs from GitLab, persists them into
 * PostgreSQL, broadcasts a Mercure `changed` event on transitions so Table and
 * Kanban stay in sync, and returns the freshly computed pipeline indicator.
 */
final class PipelineStatusController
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
        private readonly MergeRequestRepository $mergeRequests,
        private readonly PipelineRepository $pipelines,
        private readonly DatasetRepository $datasetRepository,
        private readonly GitLabClientInterface $gitlabClient,
        private readonly GitLabHealthService $healthService,
        private readonly null|HubInterface $hub = null,
    ) {
    }

    #[Route(
        '/api/mrs/{id}/pipeline-status',
        name: 'api_mr_pipeline_status',
        methods: ['GET'],
        requirements: ['id' => '\d+'],
    )]
    public function status(int $id): JsonResponse
    {
        $mr = $this->mergeRequests->findById($id);
        if ($mr === null) {
            return new JsonResponse(['ok' => false, 'error' => 'Merge request not found.'], 404);
        }

        $projectId = (int) $mr['project_id'];
        $iid = (int) $mr['iid'];
        $mrWebUrl = is_string($mr['web_url'] ?? null) ? trim($mr['web_url']) : '';
        $now = time();

        $datasetBefore = $this->datasetRepository->load();
        /** @var list<array{id: int, status: string, web_url?: null|string}> $prevPipelines */
        $prevPipelines = [];
        foreach ($datasetBefore->pipelines as $row) {
            if ((int) ($row['merge_request_id'] ?? 0) !== $id) {
                continue;
            }
            $prevPipelines[] = [
                'id' => (int) ($row['id'] ?? 0),
                'status' => (string) ($row['status'] ?? ''),
                'web_url' => is_string($row['web_url'] ?? null) ? $row['web_url'] : null,
            ];
        }
        /** @var list<array{pipeline_id: int, status: string}> $prevJobs */
        $prevJobs = [];
        foreach ($datasetBefore->jobs as $row) {
            if ((int) ($row['merge_request_id'] ?? 0) !== $id) {
                continue;
            }
            $prevJobs[] = [
                'pipeline_id' => (int) ($row['pipeline_id'] ?? 0),
                'status' => (string) ($row['status'] ?? ''),
            ];
        }
        $prevComputed = PipelineIndicator::compute($prevPipelines, $prevJobs);
        $prevLatest = PipelineIndicator::latest($prevPipelines);
        $prevLatestId = $prevLatest !== null ? $prevLatest['id'] : null;

        try {
            $rawPipelines = $this->gitlabClient->pipelines($projectId, $iid);
        } catch (GitLabException $e) {
            return $this->errorResponse($e, $now);
        }

        $this->healthService->reportSuccess($now);

        usort(
            $rawPipelines,
            static fn (array $a, array $b): int => (is_numeric($b['id'] ?? null) ? (int) $b['id'] : 0)
                <=> (is_numeric($a['id'] ?? null) ? (int) $a['id'] : 0),
        );

        /** @var list<array{id: int, status: string, web_url: null|string}> $storedPipelines */
        $storedPipelines = [];
        /** @var list<array{pipeline_id: int, status: string}> $storedJobs */
        $storedJobs = [];

        foreach ($rawPipelines as $idx => $pipeline) {
            $pipelineId = is_numeric($pipeline['id'] ?? null) ? (int) $pipeline['id'] : 0;
            if ($pipelineId <= 0) {
                continue;
            }
            $status = $this->resolvePipelineStatus($pipeline);
            $webUrl = is_string($pipeline['web_url'] ?? null) && trim($pipeline['web_url']) !== ''
                ? trim($pipeline['web_url'])
                : null;

            $this->pipelines->upsertPipeline([
                'id' => $pipelineId,
                'merge_request_id' => $id,
                'status' => $status,
                'created_at' => $this->parseTime($pipeline['created_at'] ?? null),
                'updated_at' => $this->parseTime($pipeline['updated_at'] ?? null),
                'web_url' => $webUrl,
            ]);

            $storedPipelines[] = [
                'id' => $pipelineId,
                'status' => $status,
                'web_url' => $webUrl,
            ];

            if (
                $idx === 0
                && (in_array($status, self::RUNNING_STATUSES, true) || $status === 'success')
            ) {
                try {
                    $rawJobs = $this->gitlabClient->jobs($projectId, $pipelineId);
                } catch (GitLabException) {
                    $rawJobs = [];
                }

                foreach ($rawJobs as $job) {
                    $jobId = is_numeric($job['id'] ?? null) ? (int) $job['id'] : 0;
                    if ($jobId <= 0) {
                        continue;
                    }
                    $jobStatus = is_string($job['status'] ?? null) ? trim($job['status']) : '';
                    $allowFailure = is_bool($job['allow_failure'] ?? null) && $job['allow_failure'];
                    if ($jobStatus === 'failed' && $allowFailure) {
                        $jobStatus = 'warning';
                    }

                    $this->pipelines->upsertJob([
                        'id' => $jobId,
                        'pipeline_id' => $pipelineId,
                        'merge_request_id' => $id,
                        'status' => $jobStatus,
                    ]);

                    $storedJobs[] = [
                        'pipeline_id' => $pipelineId,
                        'status' => $jobStatus,
                    ];
                }
            }
        }

        $computed = PipelineIndicator::compute($storedPipelines, $storedJobs);
        $latest = PipelineIndicator::latest($storedPipelines);
        $latestId = $latest !== null ? $latest['id'] : null;
        $pipelineUrl = $latest !== null
            ? PipelineIndicator::deriveUrl($latest['web_url'] ?? null, $mrWebUrl, $latest['id'])
            : null;

        $changed = $prevLatestId !== $latestId
            || $prevComputed['status'] !== $computed['status']
            || $prevComputed['indicator'] !== $computed['indicator']
            || $prevComputed['tint'] !== $computed['tint'];

        if ($changed && $this->hub !== null) {
            try {
                $this->hub->publish(new Update(
                    'data',
                    (string) json_encode(['type' => 'changed', 'mr_id' => $id]),
                ));
            } catch (Throwable) {
                // Mercure hub outage must never fail the status response
            }
        }

        return new JsonResponse([
            'ok' => true,
            'mr_id' => $id,
            'changed' => $changed,
            'pipeline_id' => $latestId,
            'pipeline' => [
                'status' => $computed['status'],
                'indicator' => $computed['indicator'],
                'tint' => $computed['tint'],
                'url' => $pipelineUrl,
            ],
            'pipeline_url' => $pipelineUrl,
        ]);
    }

    /**
     * @param array<array-key, mixed> $pipeline
     */
    private function resolvePipelineStatus(array $pipeline): string
    {
        $status = is_string($pipeline['status'] ?? null) ? trim($pipeline['status']) : '';
        $detailed = $pipeline['detailed_status'] ?? null;
        if (is_array($detailed)) {
            $group = is_string($detailed['group'] ?? null) ? trim($detailed['group']) : '';
            $icon = is_string($detailed['icon'] ?? null) ? trim($detailed['icon']) : '';
            if ($group === 'success-with-warnings' || $icon === 'status_warning') {
                return 'warning';
            }
        }

        return $status;
    }

    private function parseTime(mixed $value): null|int
    {
        if (!is_string($value) || trim($value) === '') {
            return null;
        }
        $ts = strtotime($value);

        return $ts === false ? null : $ts;
    }

    private function errorResponse(GitLabException $e, int $now): JsonResponse
    {
        $classified = GitLabConnectivityClassifier::classifyThrowable($e);
        if ($classified['vpn_down']) {
            $this->healthService->reportFailure($e, $now, 'pipeline_status');

            return new JsonResponse([
                'ok' => false,
                'vpn_down' => true,
                'auth_error' => false,
                'error' => $classified['error'] ?? 'GitLab unreachable while checking pipeline status.',
            ], 503);
        }

        $status = $e->statusCode();
        $httpStatus = $status !== null && $status >= 400 && $status <= 499 ? $status : 502;

        return new JsonResponse([
            'ok' => false,
            'vpn_down' => false,
            'auth_error' => $classified['auth_error'],
            'error' => $classified['error'] ?? $e->getMessage(),
        ], $httpStatus);
    }
}
