<?php

declare(strict_types=1);

namespace App\Controller;

use App\ReadModel\DatasetRepository;
use App\ReadModel\KanbanClassifier;
use App\Review\Domain\MergeRequest\MergeRequestRepository;
use App\Review\Infrastructure\Git\GitDiffParser;
use App\Review\Infrastructure\Git\GitMirrorService;
use App\Review\Infrastructure\GitLab\GitLabClientInterface;
use InvalidArgumentException;
use Symfony\Component\HttpFoundation\JsonResponse;
use Symfony\Component\HttpFoundation\Request;
use Symfony\Component\Routing\Attribute\Route;
use Throwable;

use function array_filter;
use function array_map;
use function array_unique;
use function array_values;
use function explode;
use function is_array;
use function is_string;
use function max;
use function min;
use function preg_match;
use function trim;

/**
 * Local bare-Git mirror diff endpoint for the Smooth CR Viewer.
 *
 * `GET /api/mrs/{id}/diff?mode=commits|squashed&offset=0&limit=3&test_patterns=...`
 */
final class DiffController
{
    public function __construct(
        private readonly MergeRequestRepository $mergeRequests,
        private readonly DatasetRepository $datasetRepository,
        private readonly GitMirrorService $gitMirror,
        private readonly KanbanClassifier $kanbanClassifier = new KanbanClassifier(),
        private readonly null|GitLabClientInterface $gitlabClient = null,
    ) {
    }

    #[Route('/api/mrs/{id}/diff', name: 'api_mr_diff', methods: ['GET'], requirements: ['id' => '\d+'])]
    public function diff(int $id, Request $request): JsonResponse
    {
        $mr = $this->mergeRequests->findById($id);
        if ($mr === null) {
            return new JsonResponse(['error' => 'Merge request not found.'], 404);
        }

        $projectId = (int) $mr['project_id'];
        $projects = $this->datasetRepository->projectInfos();
        $project = $projects[$projectId] ?? null;
        $projectPath = $project !== null ? $project['path_with_namespace'] : '';

        $dataset = $this->datasetRepository->load();
        $headSha = $this->kanbanClassifier->headShaFor($mr, $dataset);
        if ($headSha === null || $headSha === '') {
            return new JsonResponse(['error' => 'Merge request head commit SHA is not cached yet.'], 422);
        }

        $targetBranch = is_string($mr['target_branch'] ?? null) && trim($mr['target_branch']) !== ''
            ? trim($mr['target_branch'])
            : 'master';

        $mode = $request->query->get('mode') === 'squashed' ? 'squashed' : 'commits';
        $manifestOnly = $request->query->get('manifest') === '1';
        $initialLimit = max(0, min(12, (int) $request->query->get('initial_limit', '4')));
        $commitShaParam = $request->query->get('commit_sha');
        $commitSha = is_string($commitShaParam) && trim($commitShaParam) !== '' ? trim($commitShaParam) : null;
        $requestedFiles = $this->parseFilesParam($request);
        $offset = max(0, (int) $request->query->get('offset', '0'));
        $limit = max(0, (int) $request->query->get('limit', '0'));
        $refresh = $request->query->get('refresh') === '1';

        $patternsParam = $request->query->get('test_patterns');
        $testPatterns = GitDiffParser::DEFAULT_TEST_PATTERNS;
        if (is_string($patternsParam) && trim($patternsParam) !== '') {
            $parsed = array_values(array_filter(
                array_map(static fn (string $p): string => trim($p), explode(',', $patternsParam)),
                static fn (string $p): bool => $p !== '',
            ));
            if ($parsed !== []) {
                $testPatterns = $parsed;
            }
        }

        $personalPat = trim((string) $request->headers->get('X-GitLab-Token', ''));
        $fallbackToken = $personalPat !== '' ? $personalPat : null;

        $runExtract = function () use (
            $manifestOnly,
            $requestedFiles,
            $projectId,
            $headSha,
            $targetBranch,
            $mode,
            $initialLimit,
            $commitSha,
            $offset,
            $limit,
            $testPatterns,
        ): array {
            if ($manifestOnly) {
                return $this->gitMirror->extractDiffManifest(
                    $projectId,
                    $headSha,
                    $targetBranch,
                    $mode,
                    $testPatterns,
                    $initialLimit,
                );
            }
            if ($requestedFiles !== []) {
                return $this->gitMirror->extractFileDiffs(
                    $projectId,
                    $headSha,
                    $targetBranch,
                    $mode,
                    $commitSha,
                    $requestedFiles,
                    $testPatterns,
                );
            }

            return $this->gitMirror->extractDiff(
                $projectId,
                $headSha,
                $targetBranch,
                $mode,
                $offset,
                $limit,
                $testPatterns,
            );
        };

        try {
            if (!$this->gitMirror->hasMirror($projectId) || $refresh) {
                if ($projectPath === '') {
                    return new JsonResponse(['error' => 'Project path unavailable for Git mirror clone.'], 422);
                }
                $this->gitMirror->ensureMirrored($projectId, $projectPath, true, $fallbackToken);
            }

            try {
                $diff = $runExtract();
            } catch (Throwable) {
                // Commit might be newer than the mirror; fetch once and retry.
                if ($projectPath !== '') {
                    $this->gitMirror->ensureMirrored($projectId, $projectPath, true, $fallbackToken);
                }
                $diff = $runExtract();
            }
        } catch (Throwable $e) {
            return new JsonResponse([
                'error' => GitMirrorService::redactSecrets($e->getMessage(), $personalPat),
            ], 502);
        }

        $commitsBehind = $this->gitMirror->commitsBehindTarget($projectId, $headSha, $targetBranch);
        $description = $this->resolveDescription($id, $mr, $projectId, $manifestOnly);

        return new JsonResponse([
            'mr_id' => $id,
            'project_id' => $projectId,
            'commits_behind_target' => $commitsBehind,
            'description' => $description,
            ...$diff,
        ]);
    }

    /**
     * Reads a bounded 1-based line slice of a file directly from the local bare
     * Git mirror for expanding hidden diff context lines.
     *
     * `GET /api/mrs/{id}/file-lines?sha=<sha>&path=<path>&from=<1-based>&to=<1-based>`
     */
    #[Route('/api/mrs/{id}/file-lines', name: 'api_mr_file_lines', methods: ['GET'], requirements: ['id' => '\d+'])]
    public function fileLines(int $id, Request $request): JsonResponse
    {
        $mr = $this->mergeRequests->findById($id);
        if ($mr === null) {
            return new JsonResponse(['error' => 'Merge request not found.'], 404);
        }

        $sha = trim((string) $request->query->get('sha', ''));
        $path = trim((string) $request->query->get('path', ''));
        $from = (int) $request->query->get('from', '1');
        $to = (int) $request->query->get('to', (string) ($from + 19));

        if ($sha === '' || preg_match('/^[0-9a-f]{7,40}$/i', $sha) !== 1) {
            return new JsonResponse(['error' => 'A valid commit or blob SHA is required.'], 400);
        }
        if ($path === '') {
            return new JsonResponse(['error' => 'File path is required.'], 400);
        }
        if ($from < 1 || $to < $from) {
            return new JsonResponse(['error' => 'Invalid line range (from >= 1 and to >= from required).'], 400);
        }

        $projectId = (int) $mr['project_id'];
        if (!$this->gitMirror->hasMirror($projectId)) {
            return new JsonResponse(['error' => 'Local git mirror is not initialized for this project.'], 422);
        }

        try {
            $slice = $this->gitMirror->readFileLines($projectId, $sha, $path, $from, $to);
        } catch (InvalidArgumentException $e) {
            return new JsonResponse(['error' => $e->getMessage()], 400);
        } catch (Throwable $e) {
            return new JsonResponse([
                'error' => GitMirrorService::redactSecrets($e->getMessage()),
            ], 404);
        }

        return new JsonResponse([
            'mr_id' => $id,
            'project_id' => $projectId,
            'sha' => $sha,
            'path' => $path,
            ...$slice,
        ]);
    }

    /**
     * Returns the MR's cached description, lazily backfilling once from GitLab
     * when the manifest is opened for an MR whose stored description is NULL
     * (persisting `''` when empty so empty descriptions are not re-fetched).
     *
     * @param array<string, int|float|string|null> $mr
     */
    private function resolveDescription(int $id, array $mr, int $projectId, bool $manifestOnly): string
    {
        $stored = $mr['description'] ?? null;
        if ($stored !== null) {
            return (string) $stored;
        }
        if (!$manifestOnly || $this->gitlabClient === null) {
            return '';
        }

        $iid = (int) ($mr['iid'] ?? 0);
        if ($iid <= 0) {
            return '';
        }

        try {
            $remote = $this->gitlabClient->mergeRequest($projectId, $iid);
            $raw = $remote['description'] ?? null;
            $description = is_string($raw) ? $raw : '';
            $this->mergeRequests->updateDescription($id, $description);

            return $description;
        } catch (Throwable) {
            // Never break diff loading if GitLab is unreachable or returns an error.
            return '';
        }
    }

    /**
     * Parses `?files[]=a&files[]=b` or `?files=a,b` into a deduplicated list.
     *
     * @return list<string>
     */
    private function parseFilesParam(Request $request): array
    {
        $all = $request->query->all();
        $raw = $all['files'] ?? null;
        $items = [];
        if (is_array($raw)) {
            foreach ($raw as $entry) {
                if (is_string($entry) && trim($entry) !== '') {
                    $items[] = trim($entry);
                }
            }
        } elseif (is_string($raw) && trim($raw) !== '') {
            foreach (explode(',', $raw) as $entry) {
                if (trim($entry) !== '') {
                    $items[] = trim($entry);
                }
            }
        }

        return array_values(array_unique($items));
    }
}
