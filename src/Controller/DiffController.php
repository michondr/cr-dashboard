<?php

declare(strict_types=1);

namespace App\Controller;

use App\ReadModel\DatasetRepository;
use App\ReadModel\KanbanClassifier;
use App\ReadModel\TargetBranchResolver;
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
        $projectDefaultBranch = $project !== null ? ($project['default_branch'] ?? null) : null;

        $dataset = $this->datasetRepository->load();
        $headSha = $this->kanbanClassifier->headShaFor($mr, $dataset);
        if ($headSha === null || $headSha === '') {
            return new JsonResponse(['error' => 'Merge request head commit SHA is not cached yet.'], 422);
        }

        $mode = $request->query->get('mode') === 'squashed' ? 'squashed' : 'commits';
        $manifestOnly = $request->query->get('manifest') === '1';

        $meta = $this->resolveMrMetadata($id, $mr, $projectId, $manifestOnly);
        $description = $meta['description'];
        $sourceBranch = $meta['source_branch'];
        $targetBranchRaw = $meta['target_branch'];
        $defaultBranchFallback = $projectDefaultBranch !== null && trim($projectDefaultBranch) !== ''
            ? trim($projectDefaultBranch)
            : 'master';
        $targetBranch = $targetBranchRaw !== null && $targetBranchRaw !== ''
            ? $targetBranchRaw
            : $defaultBranchFallback;
        $isNonDefaultTarget = TargetBranchResolver::isNonDefaultTarget(
            $targetBranchRaw ?? $targetBranch,
            $projectDefaultBranch,
        );
        $resolvedTargetMr = $isNonDefaultTarget
            ? TargetBranchResolver::resolveTargetMr($id, $projectId, $targetBranch, $dataset->mrs)
            : null;
        $fallbackBaseSha = ($resolvedTargetMr !== null ? $resolvedTargetMr['head_sha'] : null)
            ?? $meta['remote_base_sha'];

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
            $fallbackBaseSha,
        ): array {
            if ($manifestOnly) {
                return $this->gitMirror->extractDiffManifest(
                    $projectId,
                    $headSha,
                    $targetBranch,
                    $mode,
                    $testPatterns,
                    $initialLimit,
                    $fallbackBaseSha,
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
                    $fallbackBaseSha,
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
                $fallbackBaseSha,
            );
        };

        try {
            $fetchedThisRequest = false;
            if (!$this->gitMirror->hasMirror($projectId) || $refresh) {
                if ($projectPath === '') {
                    return new JsonResponse(['error' => 'Project path unavailable for Git mirror clone.'], 422);
                }
                $this->gitMirror->ensureMirrored($projectId, $projectPath, true, $fallbackToken);
                $fetchedThisRequest = true;
            }

            try {
                $diff = $runExtract();
                if ($isNonDefaultTarget && $diff['base_sha'] === null && !$fetchedThisRequest && $projectPath !== '') {
                    $this->gitMirror->ensureMirrored($projectId, $projectPath, true, $fallbackToken);
                    $diff = $runExtract();
                }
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

        $commitsBehind = $this->gitMirror->commitsBehindTarget($projectId, $headSha, $targetBranch, $fallbackBaseSha);

        return new JsonResponse([
            'mr_id' => $id,
            'project_id' => $projectId,
            'commits_behind_target' => $commitsBehind,
            'description' => $description,
            'source_branch' => $sourceBranch,
            'target_branch' => $targetBranch,
            'is_non_default_target' => $isNonDefaultTarget,
            'target_mr' => TargetBranchResolver::toApiTargetMr($resolvedTargetMr),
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
     * Returns the MR's cached description & branch metadata, lazily backfilling
     * once from GitLab when description (on manifest open) or target/source
     * branch is NULL in Postgres.
     *
     * @param array<string, int|float|string|null> $mr
     *
     * @return array{
     *   description: string,
     *   source_branch: null|string,
     *   target_branch: null|string,
     *   remote_base_sha: null|string
     * }
     */
    private function resolveMrMetadata(int $id, array $mr, int $projectId, bool $manifestOnly): array
    {
        $storedDesc = $mr['description'] ?? null;
        $storedTarget = is_string($mr['target_branch'] ?? null) && trim($mr['target_branch']) !== ''
            ? trim($mr['target_branch'])
            : null;
        $storedSource = is_string($mr['source_branch'] ?? null) && trim($mr['source_branch']) !== ''
            ? trim($mr['source_branch'])
            : null;

        $needsDesc = $manifestOnly && $storedDesc === null;
        $needsBranches = $storedTarget === null || $storedSource === null;

        if ((!$needsDesc && !$needsBranches) || $this->gitlabClient === null) {
            return [
                'description' => $storedDesc === null ? '' : (string) $storedDesc,
                'source_branch' => $storedSource,
                'target_branch' => $storedTarget,
                'remote_base_sha' => null,
            ];
        }

        $iid = (int) ($mr['iid'] ?? 0);
        if ($iid <= 0) {
            return [
                'description' => $storedDesc === null ? '' : (string) $storedDesc,
                'source_branch' => $storedSource,
                'target_branch' => $storedTarget,
                'remote_base_sha' => null,
            ];
        }

        try {
            $remote = $this->gitlabClient->mergeRequest($projectId, $iid);
            $description = $storedDesc === null
                ? (is_string($remote['description'] ?? null) ? $remote['description'] : '')
                : (string) $storedDesc;
            if ($needsDesc) {
                $this->mergeRequests->updateDescription($id, $description);
            }

            $remoteTarget = is_string($remote['target_branch'] ?? null) && trim($remote['target_branch']) !== ''
                ? trim($remote['target_branch'])
                : null;
            $remoteSource = is_string($remote['source_branch'] ?? null) && trim($remote['source_branch']) !== ''
                ? trim($remote['source_branch'])
                : null;
            if ($needsBranches && ($remoteTarget !== null || $remoteSource !== null)) {
                $this->mergeRequests->updateBranches($id, $remoteTarget, $remoteSource);
            }

            $diffRefs = is_array($remote['diff_refs'] ?? null) ? $remote['diff_refs'] : [];
            $remoteBaseSha = is_string($diffRefs['base_sha'] ?? null) && trim($diffRefs['base_sha']) !== ''
                ? trim($diffRefs['base_sha'])
                : null;

            return [
                'description' => $description,
                'source_branch' => $storedSource ?? $remoteSource,
                'target_branch' => $storedTarget ?? $remoteTarget,
                'remote_base_sha' => $remoteBaseSha,
            ];
        } catch (Throwable) {
            // Never break diff loading if GitLab is unreachable or returns an error.
            return [
                'description' => $storedDesc === null ? '' : (string) $storedDesc,
                'source_branch' => $storedSource,
                'target_branch' => $storedTarget,
                'remote_base_sha' => null,
            ];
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
