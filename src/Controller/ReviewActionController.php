<?php

declare(strict_types=1);

namespace App\Controller;

use App\ReadModel\ApiBuilder;
use App\ReadModel\Dataset;
use App\ReadModel\DatasetRepository;
use App\ReadModel\KanbanClassifier;
use App\Review\Domain\MergeRequest\MergeRequestRepository;
use App\Review\Domain\User\UserRepository;
use App\Review\Infrastructure\GitLab\GitLabConnectivityClassifier;
use App\Review\Infrastructure\GitLab\GitLabException;
use App\Review\Infrastructure\GitLab\GitLabHealthService;
use App\Review\Infrastructure\GitLab\GitLabReviewActionClientInterface;
use App\Review\Infrastructure\Persistence\StandupClearStore;
use App\Review\Infrastructure\Persistence\UserReviewStateStore;
use App\Shared\Infrastructure\Persistence\PortableTimestamp;
use Doctrine\DBAL\Connection;
use Symfony\Component\HttpFoundation\JsonResponse;
use Symfony\Component\HttpFoundation\Request;
use Symfony\Component\Mercure\HubInterface;
use Symfony\Component\Mercure\Update;
use Symfony\Component\Routing\Attribute\Route;
use Throwable;

use function count;
use function ctype_digit;
use function in_array;
use function is_array;
use function is_int;
use function is_string;
use function json_decode;
use function json_encode;
use function sprintf;
use function strtolower;
use function strtotime;
use function time;
use function trim;

/**
 * Phase 3 Kanban & reviewer action endpoints:
 *  - GET  /api/kanban?user=<id>
 *  - POST /api/standup/clear
 *  - POST /api/mrs/{id}/approve          (personal PAT via X-GitLab-Token)
 *  - POST /api/mrs/{id}/request-changes  (personal PAT via X-GitLab-Token)
 */
final class ReviewActionController
{
    public function __construct(
        private readonly ApiBuilder $apiBuilder,
        private readonly MergeRequestRepository $mergeRequests,
        private readonly UserRepository $users,
        private readonly DatasetRepository $datasetRepository,
        private readonly KanbanClassifier $kanbanClassifier,
        private readonly UserReviewStateStore $reviewStates,
        private readonly StandupClearStore $standupClears,
        private readonly GitLabReviewActionClientInterface $reviewClient,
        private readonly GitLabHealthService $healthService,
        private readonly Connection $connection,
        private readonly HubInterface $hub,
    ) {
    }

    #[Route('/api/kanban', name: 'api_kanban', methods: ['GET'])]
    public function kanban(Request $request): JsonResponse
    {
        $userId = $this->resolveUserId($request, null);
        if ($userId === null) {
            return new JsonResponse(['error' => 'A positive numeric user query parameter is required.'], 400);
        }
        $excludeUsers = Dataset::parseExcludeUsersParam($request->query->get('exclude_users'));
        $rawIncludeStale = $request->query->get('include_stale');
        $includeStale = is_string($rawIncludeStale)
            && in_array(strtolower(trim($rawIncludeStale)), ['1', 'true', 'yes'], true);

        return new JsonResponse($this->apiBuilder->buildKanban($userId, time(), $excludeUsers, $includeStale));
    }

    #[Route('/api/standup/clear', name: 'api_standup_clear', methods: ['POST'])]
    public function clearStandup(Request $request): JsonResponse
    {
        $payload = $this->decodeJson($request);
        if (is_array($payload) && ($payload['column'] ?? null) === 'merged') {
            return $this->clearMerged($request);
        }

        $userId = $this->resolveUserId($request, $payload);
        if ($userId === null) {
            return new JsonResponse(['error' => 'A positive user_id is required to clear approved MRs.'], 400);
        }

        $excludeUsers = Dataset::parseExcludeUsersParam($request->query->get('exclude_users'));
        $now = time();
        $before = $this->apiBuilder->buildKanban($userId, $now, $excludeUsers);
        $mrIds = [];
        foreach ($before['approved_standup'] as $mr) {
            if (is_int($mr['id'] ?? null)) {
                $mrIds[] = $mr['id'];
            }
        }

        $cleared = $this->standupClears->clearForUser($userId, $mrIds, $now);
        $after = $this->apiBuilder->buildKanban($userId, $now, $excludeUsers);

        return new JsonResponse([
            'ok' => true,
            'column' => 'approved',
            'user_id' => $userId,
            'cleared_count' => count($mrIds),
            'cleared_at' => PortableTimestamp::toIso($cleared['cleared_at']),
            'kanban' => $after,
        ]);
    }

    #[Route('/api/standup/clear-merged', name: 'api_standup_clear_merged', methods: ['POST'])]
    #[Route('/api/kanban/clear-merged', name: 'api_kanban_clear_merged', methods: ['POST'])]
    public function clearMerged(Request $request): JsonResponse
    {
        $payload = $this->decodeJson($request);
        $userId = $this->resolveUserId($request, $payload);
        if ($userId === null) {
            return new JsonResponse(['error' => 'A positive user_id is required to clear merged MRs.'], 400);
        }

        $excludeUsers = Dataset::parseExcludeUsersParam($request->query->get('exclude_users'));
        $now = time();
        $before = $this->apiBuilder->buildKanban($userId, $now, $excludeUsers);
        $mrIds = [];
        foreach ($before['merged'] as $mr) {
            if (is_int($mr['id'] ?? null)) {
                $mrIds[] = $mr['id'];
            }
        }

        $cleared = $this->standupClears->clearMergedForUser($userId, $mrIds, $now);
        $after = $this->apiBuilder->buildKanban($userId, $now, $excludeUsers);

        return new JsonResponse([
            'ok' => true,
            'column' => 'merged',
            'user_id' => $userId,
            'cleared_count' => count($mrIds),
            'merged_cleared_at' => PortableTimestamp::toIso($cleared['merged_cleared_at']),
            'kanban' => $after,
        ]);
    }

    #[Route('/api/mrs/{id}/approve', name: 'api_mr_approve', methods: ['POST'], requirements: ['id' => '\d+'])]
    public function approve(int $id, Request $request): JsonResponse
    {
        return $this->handleReviewAction($id, $request, 'approve');
    }

    #[Route(
        '/api/mrs/{id}/request-changes',
        name: 'api_mr_request_changes',
        methods: ['POST'],
        requirements: ['id' => '\d+'],
    )]
    public function requestChanges(int $id, Request $request): JsonResponse
    {
        return $this->handleReviewAction($id, $request, 'request_changes');
    }

    private function handleReviewAction(int $id, Request $request, string $action): JsonResponse
    {
        $pat = trim((string) $request->headers->get('X-GitLab-Token', ''));
        if ($pat === '') {
            return new JsonResponse([
                'ok' => false,
                'auth_error' => true,
                'vpn_down' => false,
                'error' => 'Personal GitLab PAT required. Add your personal PAT in Settings → GitLab & Auth.',
            ], 401);
        }

        $mr = $this->mergeRequests->findById($id);
        if ($mr === null) {
            return new JsonResponse(['ok' => false, 'error' => 'Merge request not found.'], 404);
        }

        $now = time();
        $userProbe = $this->reviewClient->verifyPersonalUser($pat);
        $userError = $this->errorResponseForGitLabProbe($userProbe, $now, 'Personal PAT verification failed.', $pat);
        if ($userError !== null) {
            return $userError;
        }

        $decodedUser = json_decode($userProbe['body'], true);
        if (!is_array($decodedUser) || !is_int($decodedUser['id'] ?? null) || $decodedUser['id'] <= 0) {
            return new JsonResponse([
                'ok' => false,
                'auth_error' => true,
                'vpn_down' => false,
                'error' => 'Unable to identify GitLab user from personal PAT.',
            ], 401);
        }

        $userId = $decodedUser['id'];
        $this->users->upsert([
            'id' => $userId,
            'name' => is_string($decodedUser['name'] ?? null) ? $decodedUser['name'] : 'Reviewer',
            'username' => is_string($decodedUser['username'] ?? null) ? $decodedUser['username'] : '',
            'avatar_url' => is_string($decodedUser['avatar_url'] ?? null) ? $decodedUser['avatar_url'] : null,
        ]);

        $projectId = (int) $mr['project_id'];
        $iid = (int) $mr['iid'];
        $payload = $this->decodeJson($request) ?? [];
        $note = is_string($payload['note'] ?? null) ? $payload['note'] : '';

        $actionProbe = $action === 'approve'
            ? $this->reviewClient->approveMergeRequest($projectId, $iid, $pat)
            : $this->reviewClient->requestChangesMergeRequest($projectId, $iid, $pat, $note);

        if ($actionProbe['status'] === 401 || $actionProbe['status'] === 403) {
            $disambiguated = $this->disambiguateReviewActionAuthError(
                $id,
                $projectId,
                $iid,
                $userId,
                $mr,
                $action,
                $pat,
                $actionProbe,
                $now,
            );
            if ($disambiguated !== null) {
                return $disambiguated;
            }
        }

        $actionError = $this->errorResponseForGitLabProbe(
            $actionProbe,
            $now,
            $action === 'approve' ? 'Failed to approve merge request.' : 'Failed to request changes on merge request.',
            $pat,
        );
        if ($actionError !== null) {
            return $actionError;
        }

        $this->healthService->reportSuccess($now);

        if ($action === 'approve') {
            $this->connection->executeStatement(
                'DELETE FROM approvals WHERE merge_request_id = ? AND user_id = ?',
                [$id, $userId],
            );
            $this->connection->executeStatement(
                'INSERT INTO approvals (merge_request_id, user_id, created_at) VALUES (?, ?, ?)',
                [$id, $userId, PortableTimestamp::toStorage($now)],
            );
            $this->reviewStates->recordApproval($id, $userId, $now, $now);
            $this->standupClears->unclearMergeRequest($userId, $id);
        } else {
            $this->connection->executeStatement(
                'DELETE FROM approvals WHERE merge_request_id = ? AND user_id = ?',
                [$id, $userId],
            );
            $dataset = $this->datasetRepository->load();
            $headSha = $this->kanbanClassifier->headShaFor($mr, $dataset);
            $this->reviewStates->recordRequestChanges($id, $userId, $headSha, $now, $now);
        }

        $this->publishMrChanged($id);

        return new JsonResponse([
            'ok' => true,
            'action' => $action,
            'mr_id' => $id,
            'user_id' => $userId,
            'kanban' => $this->apiBuilder->buildKanban($userId, $now),
        ]);
    }

    /**
     * GitLab's `/approve` (and `/unapprove`) API famously returns HTTP 401
     * Unauthorized for non-auth business rules: already-merged or closed MRs,
     * self-approval when disabled, or already-approved MRs. Because
     * `verifyPersonalUser` already succeeded, probe the live MR with the same
     * PAT so we never falsely tell the reviewer their valid PAT was rejected.
     *
     * @param array<string, int|float|string|null> $mr
     * @param array{status: int, body: string, seconds: float} $actionProbe
     */
    private function disambiguateReviewActionAuthError(
        int $mrId,
        int $projectId,
        int $iid,
        int $userId,
        array $mr,
        string $action,
        string $pat,
        array $actionProbe,
        int $now,
    ): null|JsonResponse {
        $classified = GitLabConnectivityClassifier::classifyResponse(
            $actionProbe['status'],
            $actionProbe['body'],
            $pat,
        );
        if ($classified['error_code'] === 'insufficient_scope') {
            return null;
        }

        $mrProbe = $this->reviewClient->fetchMergeRequest($projectId, $iid, $pat);
        if ($mrProbe['status'] === 401) {
            return null;
        }
        if ($mrProbe['status'] < 200 || $mrProbe['status'] >= 300) {
            return null;
        }

        $liveMr = json_decode($mrProbe['body'], true);
        if (!is_array($liveMr)) {
            return null;
        }

        $liveState = is_string($liveMr['state'] ?? null) ? strtolower(trim($liveMr['state'])) : '';
        $verbPassive = $action === 'approve' ? 'approved' : 'marked for changes';

        if ($liveState === 'merged') {
            $mergedAtRaw = is_string($liveMr['merged_at'] ?? null) ? strtotime($liveMr['merged_at']) : false;
            $mergedTs = $mergedAtRaw !== false ? $mergedAtRaw : $now;
            $this->connection->executeStatement(
                'UPDATE merge_requests
                 SET state = ?, merged_at = COALESCE(merged_at, ?), updated_at = ?
                 WHERE id = ?',
                [
                    'merged',
                    PortableTimestamp::toStorage($mergedTs),
                    PortableTimestamp::toStorage($now),
                    $mrId,
                ],
            );
            $this->publishMrChanged($mrId);

            return new JsonResponse([
                'ok' => false,
                'vpn_down' => false,
                'auth_error' => false,
                'status_code' => 409,
                'error_code' => 'mr_already_merged',
                'mr_state' => 'merged',
                'error' => sprintf('This MR (!%d) is already merged on GitLab and cannot be %s.', $iid, $verbPassive),
            ], 409);
        }

        if ($liveState === 'closed') {
            $closedAtRaw = is_string($liveMr['closed_at'] ?? null) ? strtotime($liveMr['closed_at']) : false;
            $closedTs = $closedAtRaw !== false ? $closedAtRaw : $now;
            $this->connection->executeStatement(
                'UPDATE merge_requests
                 SET state = ?, closed_at = COALESCE(closed_at, ?), updated_at = ?
                 WHERE id = ?',
                [
                    'closed',
                    PortableTimestamp::toStorage($closedTs),
                    PortableTimestamp::toStorage($now),
                    $mrId,
                ],
            );
            $this->publishMrChanged($mrId);

            return new JsonResponse([
                'ok' => false,
                'vpn_down' => false,
                'auth_error' => false,
                'status_code' => 409,
                'error_code' => 'mr_already_closed',
                'mr_state' => 'closed',
                'error' => sprintf('This MR (!%d) is already closed on GitLab and cannot be %s.', $iid, $verbPassive),
            ], 409);
        }

        $liveAuthor = is_array($liveMr['author'] ?? null) ? $liveMr['author'] : [];
        $authorId = is_int($liveAuthor['id'] ?? null)
            ? $liveAuthor['id']
            : (int) ($mr['author_id'] ?? 0);

        if ($action === 'approve' && $authorId > 0 && $authorId === $userId) {
            return new JsonResponse([
                'ok' => false,
                'vpn_down' => false,
                'auth_error' => false,
                'status_code' => 409,
                'error_code' => 'self_approval_forbidden',
                'mr_state' => $liveState !== '' ? $liveState : 'opened',
                'error' => sprintf(
                    'GitLab rejected approval (HTTP %d) — your PAT is valid, '
                    . 'but self-approval is not allowed for your own MR (!%d).',
                    $actionProbe['status'],
                    $iid,
                ),
            ], 409);
        }

        return new JsonResponse([
            'ok' => false,
            'vpn_down' => false,
            'auth_error' => false,
            'status_code' => 409,
            'error_code' => 'gitlab_action_rejected',
            'mr_state' => $liveState !== '' ? $liveState : 'opened',
            'error' => sprintf(
                'GitLab rejected %s (HTTP %d) — your PAT is valid, but GitLab does not allow %s !%d '
                . '(e.g. already approved, self-approval disabled, or insufficient project permissions).',
                $action === 'approve' ? 'approval' : 'requesting changes',
                $actionProbe['status'],
                $action === 'approve' ? 'approving' : 'modifying',
                $iid,
            ),
        ], 409);
    }

    /**
     * Classifies a GitLab API response through {@see GitLabConnectivityClassifier}
     * and reports VPN-down transitions to {@see GitLabHealthService}.
     *
     * @param array{status: int, body: string, seconds: float} $probe
     */
    private function errorResponseForGitLabProbe(
        array $probe,
        int $now,
        string $fallbackMessage,
        null|string $redactToken = null,
    ): null|JsonResponse {
        $status = $probe['status'];
        if ($status >= 200 && $status < 300) {
            return null;
        }

        $classified = GitLabConnectivityClassifier::classifyResponse($status, $probe['body'], $redactToken);
        if ($classified['vpn_down']) {
            $exception = $status === 0
                ? GitLabException::transportError($classified['error'] ?? $fallbackMessage)
                : GitLabException::httpError($status, $classified['error'] ?? $fallbackMessage);
            $this->healthService->reportFailure($exception, $now, 'review_action');

            return new JsonResponse([
                'ok' => false,
                'vpn_down' => true,
                'auth_error' => false,
                'status_code' => $status,
                'error' => $classified['error'] ?? $fallbackMessage,
            ], 503);
        }

        if ($classified['auth_error']) {
            $detail = $classified['upstream_detail'];
            $message = $detail !== null
                ? sprintf('GitLab rejected personal PAT (HTTP %d): %s', $status, $detail)
                : sprintf(
                    'Personal GitLab PAT was rejected (HTTP %d). Check your personal PAT scopes in Settings.',
                    $status,
                );

            return new JsonResponse([
                'ok' => false,
                'vpn_down' => false,
                'auth_error' => true,
                'status_code' => $status,
                'error_code' => $classified['error_code'],
                'required_scope' => $classified['required_scope'],
                'error' => $message,
            ], $status);
        }

        return new JsonResponse([
            'ok' => false,
            'vpn_down' => false,
            'auth_error' => false,
            'status_code' => $status,
            'error_code' => $classified['error_code'],
            'error' => $classified['error'] ?? $fallbackMessage,
        ], $status >= 400 && $status <= 499 ? $status : 502);
    }

    /**
     * @param null|array<string, mixed> $payload
     */
    private function resolveUserId(Request $request, null|array $payload): null|int
    {
        if ($payload !== null) {
            $raw = $payload['user_id'] ?? $payload['user'] ?? null;
            if (is_int($raw) && $raw > 0) {
                return $raw;
            }
            if (is_string($raw) && $raw !== '' && ctype_digit($raw)) {
                $id = (int) $raw;

                return $id > 0 ? $id : null;
            }
        }

        $query = $request->query->get('user');
        if (is_string($query) && $query !== '' && ctype_digit($query)) {
            $id = (int) $query;

            return $id > 0 ? $id : null;
        }

        return null;
    }

    /**
     * @return null|array<string, mixed>
     */
    private function decodeJson(Request $request): null|array
    {
        $content = trim($request->getContent());
        if ($content === '') {
            return [];
        }

        $decoded = json_decode($content, true);
        if (!is_array($decoded)) {
            return null;
        }
        /** @var array<string, mixed> $decoded */

        return $decoded;
    }

    private function publishMrChanged(int $mrId): void
    {
        try {
            $this->hub->publish(new Update(
                'data',
                (string) json_encode(['type' => 'changed', 'mr_id' => $mrId]),
            ));
        } catch (Throwable) {
        }
    }
}
