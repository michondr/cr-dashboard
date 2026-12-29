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
     * Fetches live merge request metadata via `GET /api/v4/projects/{projectId}/merge_requests/{iid}`
     * using the caller's personal PAT (used to disambiguate GitLab HTTP 401/403
     * rejections on already-merged, closed, or self-authored MRs).
     *
     * @return array{status: int, body: string, seconds: float}
     */
    public function fetchMergeRequest(int $projectId, int $iid, string $personalToken): array;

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

    /**
     * Fetches MR discussions using either a caller personal PAT or the shared
     * sync token when `$personalToken` is null/empty.
     *
     * @return array{status: int, body: string, seconds: float}
     */
    public function fetchMergeRequestDiscussions(
        int $projectId,
        int $iid,
        null|string $personalToken = null,
    ): array;

    /**
     * Creates a new inline diff discussion thread on a merge request.
     *
     * @param array<string, mixed> $payload
     *
     * @return array{status: int, body: string, seconds: float}
     */
    public function createInlineDiscussion(
        int $projectId,
        int $iid,
        string $personalToken,
        array $payload,
    ): array;

    /**
     * Replies to an existing inline discussion thread on a merge request.
     *
     * @return array{status: int, body: string, seconds: float}
     */
    public function replyToDiscussion(
        int $projectId,
        int $iid,
        string $discussionId,
        string $personalToken,
        string $body,
    ): array;

    /**
     * Resolves or unresolves a discussion thread on a merge request.
     *
     * @return array{status: int, body: string, seconds: float}
     */
    public function resolveDiscussion(
        int $projectId,
        int $iid,
        string $discussionId,
        string $personalToken,
        bool $resolved,
    ): array;

    /**
     * Updates the body of an existing discussion note on a merge request.
     *
     * @return array{status: int, body: string, seconds: float}
     */
    public function updateDiscussionNote(
        int $projectId,
        int $iid,
        string $discussionId,
        string $noteId,
        string $personalToken,
        string $body,
    ): array;

    /**
     * Deletes an existing discussion note on a merge request.
     *
     * @return array{status: int, body: string, seconds: float}
     */
    public function deleteDiscussionNote(
        int $projectId,
        int $iid,
        string $discussionId,
        string $noteId,
        string $personalToken,
    ): array;
}
