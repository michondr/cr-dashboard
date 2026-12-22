<?php

declare(strict_types=1);

namespace App\Review\Infrastructure\GitLab;

/**
 * Per-user write actions against GitLab using a caller-supplied personal PAT
 * (never persisted in the shared database). All methods return raw status/body
 * tuples so callers classify network/5xx errors through
 * {@see GitLabConnectivityClassifier} without leaking token values.
 */
interface GitLabReviewActionClientInterface
{
    /**
     * Resolves the owner of a personal GitLab PAT via `GET /api/v4/user`.
     *
     * @return array{status: int, body: string, seconds: float}
     */
    public function verifyPersonalUser(string $personalToken): array;

    /**
     * Approves a merge request on behalf of the personal PAT owner.
     *
     * @return array{status: int, body: string, seconds: float}
     */
    public function approveMergeRequest(int $projectId, int $iid, string $personalToken): array;

    /**
     * Requests changes on a merge request on behalf of the personal PAT owner.
     *
     * @return array{status: int, body: string, seconds: float}
     */
    public function requestChangesMergeRequest(
        int $projectId,
        int $iid,
        string $personalToken,
        string $note = '',
    ): array;
}
