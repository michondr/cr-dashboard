<?php

declare(strict_types=1);

namespace App\Controller;

use App\ReadModel\DatasetRepository;
use App\ReadModel\KanbanClassifier;
use App\Review\Domain\MergeRequest\MergeRequestRepository;
use App\Review\Infrastructure\Git\GitMirrorService;
use App\Review\Infrastructure\GitLab\GitLabConnectivityClassifier;
use App\Review\Infrastructure\GitLab\GitLabException;
use App\Review\Infrastructure\GitLab\GitLabHealthService;
use App\Review\Infrastructure\GitLab\GitLabReviewActionClientInterface;
use App\Review\Infrastructure\Persistence\ReviewCheckpointStore;
use App\Shared\Infrastructure\Persistence\PortableTimestamp;
use Symfony\Component\HttpFoundation\JsonResponse;
use Symfony\Component\HttpFoundation\Request;
use Symfony\Component\Routing\Attribute\Route;

use function array_key_exists;
use function hash;
use function is_array;
use function is_int;
use function is_numeric;
use function is_string;
use function json_decode;
use function max;
use function time;
use function trim;

/**
 * Phase 4 continuous review checkpoint endpoints:
 *  - GET /api/mrs/{id}/checkpoint
 *  - PUT /api/mrs/{id}/checkpoint
 *
 * Resolves the caller's GitLab user ID from `X-GitLab-Token` (cached in-memory
 * by SHA-256 hash; never persisted in the shared DB). Returns 401 with an
 * explicit `fallback: 'localStorage'` indicator when no PAT is supplied.
 */
final class CheckpointController
{
    private const TOKEN_CACHE_TTL = 300;

    /** @var array<string, array{user_id: int, expires_at: int}> */
    private array $tokenUserCache = [];

    public function __construct(
        private readonly MergeRequestRepository $mergeRequests,
        private readonly DatasetRepository $datasetRepository,
        private readonly ReviewCheckpointStore $checkpoints,
        private readonly GitLabReviewActionClientInterface $reviewClient,
        private readonly GitLabHealthService $healthService,
        private readonly null|GitMirrorService $gitMirror = null,
        private readonly KanbanClassifier $kanbanClassifier = new KanbanClassifier(),
    ) {
    }

    #[Route('/api/mrs/{id}/checkpoint', name: 'api_mr_checkpoint_get', methods: ['GET'], requirements: ['id' => '\d+'])]
    public function get(int $id, Request $request): JsonResponse
    {
        $mr = $this->mergeRequests->findById($id);
        if ($mr === null) {
            return new JsonResponse(['ok' => false, 'error' => 'Merge request not found.'], 404);
        }

        $now = time();
        $resolved = $this->resolveUserFromPat($request, $now);
        if ($resolved instanceof JsonResponse) {
            return $resolved;
        }

        $checkpoint = $this->checkpoints->find($resolved, $id);
        if ($checkpoint === null) {
            return new JsonResponse([
                'ok' => true,
                'exists' => false,
                'checkpoint' => [
                    'mr_id' => $id,
                    'gitlab_user_id' => $resolved,
                    'head_sha' => null,
                    'last_commit_sha' => null,
                    'last_file_path' => null,
                    'scroll_offset' => 0,
                    'seen_files' => (object) [],
                    'invalidated_files' => [],
                    'updated_at' => null,
                ],
            ]);
        }

        $dataset = $this->datasetRepository->load();
        $currentHeadSha = $this->kanbanClassifier->headShaFor($mr, $dataset);
        $targetBranch = is_string($mr['target_branch'] ?? null) && trim($mr['target_branch']) !== ''
            ? trim($mr['target_branch'])
            : 'master';
        $projectId = (int) $mr['project_id'];

        $changedPaths = [];
        $currentBlobs = [];
        $savedHeadSha = $checkpoint['head_sha'];
        $headChanged = $savedHeadSha !== null
            && $savedHeadSha !== ''
            && $currentHeadSha !== null
            && $currentHeadSha !== ''
            && $savedHeadSha !== $currentHeadSha;

        if (
            $headChanged
            && $this->gitMirror !== null
            && $this->gitMirror->hasMirror($projectId)
        ) {
            $currentBlobs = $this->gitMirror->currentFileBlobShas($projectId, $currentHeadSha, $targetBranch);
            $changedPaths = $this->gitMirror->changedFilesBetween($projectId, $savedHeadSha, $currentHeadSha);
        }

        $invalidation = $headChanged
            ? ReviewCheckpointStore::applySelectiveInvalidation(
                $checkpoint['seen_files'],
                $currentBlobs,
                $changedPaths,
            )
            : [
                'seen_files' => $checkpoint['seen_files'],
                'invalidated_files' => [],
            ];

        if ($invalidation['invalidated_files'] !== []) {
            $checkpoint = $this->checkpoints->save(
                $resolved,
                $id,
                [
                    'head_sha' => $currentHeadSha ?? $checkpoint['head_sha'],
                    'seen_files' => $invalidation['seen_files'],
                ],
                $now,
            );
        }

        return new JsonResponse([
            'ok' => true,
            'exists' => true,
            'checkpoint' => [
                'mr_id' => $id,
                'gitlab_user_id' => $resolved,
                'head_sha' => $checkpoint['head_sha'],
                'last_commit_sha' => $checkpoint['last_commit_sha'],
                'last_file_path' => $checkpoint['last_file_path'],
                'scroll_offset' => $checkpoint['scroll_offset'],
                'seen_files' => $checkpoint['seen_files'] === [] ? (object) [] : $checkpoint['seen_files'],
                'invalidated_files' => $invalidation['invalidated_files'],
                'updated_at' => PortableTimestamp::toIso($checkpoint['updated_at']),
            ],
        ]);
    }

    #[Route('/api/mrs/{id}/checkpoint', name: 'api_mr_checkpoint_put', methods: ['PUT'], requirements: ['id' => '\d+'])]
    public function put(int $id, Request $request): JsonResponse
    {
        $mr = $this->mergeRequests->findById($id);
        if ($mr === null) {
            return new JsonResponse(['ok' => false, 'error' => 'Merge request not found.'], 404);
        }

        $now = time();
        $resolved = $this->resolveUserFromPat($request, $now);
        if ($resolved instanceof JsonResponse) {
            return $resolved;
        }

        $content = trim($request->getContent());
        $decoded = $content === '' ? [] : json_decode($content, true);
        if (!is_array($decoded)) {
            return new JsonResponse(['ok' => false, 'error' => 'Invalid JSON payload.'], 400);
        }

        /** @var array{
         *   head_sha?: null|string,
         *   last_commit_sha?: null|string,
         *   last_file_path?: null|string,
         *   scroll_offset?: int,
         *   seen_files?: array<string, string>
         * } $patch
         */
        $patch = [];
        if (array_key_exists('head_sha', $decoded)) {
            $patch['head_sha'] = is_string($decoded['head_sha']) ? $decoded['head_sha'] : null;
        }
        if (array_key_exists('last_commit_sha', $decoded)) {
            $patch['last_commit_sha'] = is_string($decoded['last_commit_sha']) ? $decoded['last_commit_sha'] : null;
        }
        if (array_key_exists('last_file_path', $decoded)) {
            $patch['last_file_path'] = is_string($decoded['last_file_path']) ? $decoded['last_file_path'] : null;
        }
        if (array_key_exists('scroll_offset', $decoded) && is_numeric($decoded['scroll_offset'])) {
            $patch['scroll_offset'] = max(0, (int) $decoded['scroll_offset']);
        }
        if (array_key_exists('seen_files', $decoded) && is_array($decoded['seen_files'])) {
            $seen = [];
            foreach ($decoded['seen_files'] as $path => $sig) {
                if (is_string($path) && $path !== '' && is_string($sig)) {
                    $seen[$path] = $sig;
                }
            }
            $patch['seen_files'] = $seen;
        }

        $saved = $this->checkpoints->save($resolved, $id, $patch, $now);

        return new JsonResponse([
            'ok' => true,
            'checkpoint' => [
                'mr_id' => $id,
                'gitlab_user_id' => $resolved,
                'head_sha' => $saved['head_sha'],
                'last_commit_sha' => $saved['last_commit_sha'],
                'last_file_path' => $saved['last_file_path'],
                'scroll_offset' => $saved['scroll_offset'],
                'seen_files' => $saved['seen_files'] === [] ? (object) [] : $saved['seen_files'],
                'updated_at' => PortableTimestamp::toIso($saved['updated_at']),
            ],
        ]);
    }

    private function resolveUserFromPat(Request $request, int $now): int|JsonResponse
    {
        $pat = trim((string) $request->headers->get('X-GitLab-Token', ''));
        if ($pat === '') {
            return new JsonResponse([
                'ok' => false,
                'fallback' => 'localStorage',
                'auth_error' => true,
                'error' => 'Personal GitLab PAT not configured — review checkpoints will fall back to localStorage.',
            ], 401);
        }

        $hash = hash('sha256', $pat);
        if (array_key_exists($hash, $this->tokenUserCache) && $this->tokenUserCache[$hash]['expires_at'] > $now) {
            return $this->tokenUserCache[$hash]['user_id'];
        }

        $probe = $this->reviewClient->verifyPersonalUser($pat);
        $status = $probe['status'];
        if ($status < 200 || $status >= 300) {
            $classified = GitLabConnectivityClassifier::classifyResponse($status, $probe['body']);
            if ($classified['vpn_down']) {
                $exc = $status === 0
                    ? GitLabException::transportError($classified['error'] ?? 'GitLab unreachable.')
                    : GitLabException::httpError($status, $classified['error'] ?? 'GitLab HTTP error.');
                $this->healthService->reportFailure($exc, $now, 'checkpoint');

                return new JsonResponse([
                    'ok' => false,
                    'fallback' => 'localStorage',
                    'vpn_down' => true,
                    'error' => $classified['error'] ?? 'GitLab unreachable.',
                ], 503);
            }

            return new JsonResponse([
                'ok' => false,
                'fallback' => 'localStorage',
                'auth_error' => true,
                'error' => 'Personal GitLab PAT verification failed.',
            ], 401);
        }

        $decoded = json_decode($probe['body'], true);
        if (!is_array($decoded) || !is_int($decoded['id'] ?? null) || $decoded['id'] <= 0) {
            return new JsonResponse([
                'ok' => false,
                'fallback' => 'localStorage',
                'auth_error' => true,
                'error' => 'Unable to resolve GitLab user from personal PAT.',
            ], 401);
        }

        $userId = $decoded['id'];
        $this->tokenUserCache[$hash] = [
            'user_id' => $userId,
            'expires_at' => $now + self::TOKEN_CACHE_TTL,
        ];

        return $userId;
    }
}
