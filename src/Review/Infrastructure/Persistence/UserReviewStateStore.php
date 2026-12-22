<?php

declare(strict_types=1);

namespace App\Review\Infrastructure\Persistence;

use App\Shared\Infrastructure\Persistence\PortableTimestamp;
use Doctrine\DBAL\Connection;
use Doctrine\DBAL\Exception\TableNotFoundException;

use function array_key_exists;
use function is_int;
use function is_string;

/**
 * Portable DBAL persistence for per-(merge_request, user) review states.
 * Tracks native GitLab Request changes, unresolved discussion anchor SHAs, and
 * approval timestamps so Kanban classification reliably detects "Returned after
 * changes" when a newer head commit SHA arrives and retains Standup Approved
 * MRs across merges.
 */
final class UserReviewStateStore
{
    public function __construct(private readonly Connection $connection)
    {
    }

    /**
     * @return array<int, array{
     *   merge_request_id: int,
     *   user_id: int,
     *   requested_changes_at: null|int,
     *   requested_changes_sha: null|string,
     *   discussion_at: null|int,
     *   discussion_sha: null|string,
     *   approved_at: null|int,
     *   updated_at: int
     * }> Keyed by merge_request_id.
     */
    public function forUser(int $userId): array
    {
        try {
            $rows = $this->connection->fetchAllAssociative(
                'SELECT merge_request_id, user_id, requested_changes_at, requested_changes_sha,
                        discussion_at, discussion_sha, approved_at, updated_at
                 FROM user_review_states
                 WHERE user_id = ?',
                [$userId],
            );
        } catch (TableNotFoundException) {
            return [];
        }

        $out = [];
        foreach ($rows as $row) {
            $hydrated = $this->hydrate($row);
            $out[$hydrated['merge_request_id']] = $hydrated;
        }

        return $out;
    }

    /**
     * @return null|array{
     *   merge_request_id: int,
     *   user_id: int,
     *   requested_changes_at: null|int,
     *   requested_changes_sha: null|string,
     *   discussion_at: null|int,
     *   discussion_sha: null|string,
     *   approved_at: null|int,
     *   updated_at: int
     * }
     */
    public function find(int $mrId, int $userId): null|array
    {
        try {
            $row = $this->connection->fetchAssociative(
                'SELECT merge_request_id, user_id, requested_changes_at, requested_changes_sha,
                        discussion_at, discussion_sha, approved_at, updated_at
                 FROM user_review_states
                 WHERE merge_request_id = ? AND user_id = ?',
                [$mrId, $userId],
            );
        } catch (TableNotFoundException) {
            return null;
        }

        return $row === false ? null : $this->hydrate($row);
    }

    /**
     * Records an explicit approval by `$userId` on `$mrId`. Approval takes
     * precedence over prior change requests, so `requested_changes_*` is
     * cleared while any discussion tracking remains intact.
     */
    public function recordApproval(int $mrId, int $userId, int $approvedAt, int $now): void
    {
        $existing = $this->find($mrId, $userId);
        $this->upsert(
            $mrId,
            $userId,
            null,
            null,
            $existing['discussion_at'] ?? null,
            $existing['discussion_sha'] ?? null,
            $approvedAt,
            $now,
        );
    }

    /**
     * Records an explicit native "Request changes" action by `$userId` at the
     * MR's current head commit SHA. Clears any prior active approval timestamp.
     */
    public function recordRequestChanges(
        int $mrId,
        int $userId,
        null|string $headSha,
        int $at,
        int $now,
    ): void {
        $existing = $this->find($mrId, $userId);
        $this->upsert(
            $mrId,
            $userId,
            $at,
            $headSha !== null && $headSha !== '' ? $headSha : null,
            $existing['discussion_at'] ?? null,
            $existing['discussion_sha'] ?? null,
            null,
            $now,
        );
    }

    /**
     * Reconciles native GitLab `requested_changes` reviewer states during sync.
     * Existing `requested_changes_sha` values are preserved when a reviewer
     * remains in `requested_changes`, so a later push changing `head_sha` is
     * reliably detected as "Returned after changes".
     *
     * @param list<int> $requestedChangesUserIds
     */
    public function syncRequestedChanges(
        int $mrId,
        array $requestedChangesUserIds,
        null|string $headSha,
        int $now,
    ): void {
        $existingByUser = $this->forMergeRequest($mrId);
        $active = [];
        foreach ($requestedChangesUserIds as $uid) {
            $active[$uid] = true;
            $existing = $existingByUser[$uid] ?? null;
            if ($existing !== null && $existing['requested_changes_at'] !== null) {
                continue;
            }
            $this->upsert(
                $mrId,
                $uid,
                $now,
                $headSha !== null && $headSha !== '' ? $headSha : null,
                $existing['discussion_at'] ?? null,
                $existing['discussion_sha'] ?? null,
                $existing['approved_at'] ?? null,
                $now,
            );
        }

        foreach ($existingByUser as $uid => $existing) {
            if ($existing['requested_changes_at'] !== null && !array_key_exists($uid, $active)) {
                $this->upsert(
                    $mrId,
                    $uid,
                    null,
                    null,
                    $existing['discussion_at'],
                    $existing['discussion_sha'],
                    $existing['approved_at'],
                    $now,
                );
            }
        }
    }

    /**
     * Reconciles GitLab approvals for an MR during sync. Preserves historical
     * `approved_at` for merged MRs (Standup retention), and clears stale
     * `requested_changes_*` for any reviewer who now approves the MR.
     *
     * @param array<int, int> $approvalsByUserId user_id => approved_at epoch
     */
    public function syncApprovals(int $mrId, array $approvalsByUserId, bool $isOpen, int $now): void
    {
        $existingByUser = $this->forMergeRequest($mrId);
        foreach ($approvalsByUserId as $uid => $approvedAt) {
            $existing = $existingByUser[$uid] ?? null;
            $this->upsert(
                $mrId,
                $uid,
                null,
                null,
                $existing['discussion_at'] ?? null,
                $existing['discussion_sha'] ?? null,
                $approvedAt,
                $now,
            );
        }

        if ($isOpen) {
            foreach ($existingByUser as $uid => $existing) {
                if ($existing['approved_at'] !== null && !array_key_exists($uid, $approvalsByUserId)) {
                    $this->upsert(
                        $mrId,
                        $uid,
                        $existing['requested_changes_at'],
                        $existing['requested_changes_sha'],
                        $existing['discussion_at'],
                        $existing['discussion_sha'],
                        null,
                        $now,
                    );
                }
            }
        }
    }

    /**
     * Reconciles unresolved discussion anchors per reviewer for an MR during
     * sync. Preserves the initial `discussion_sha` while the reviewer's latest
     * unresolved discussion timestamp is unchanged, so a newer commit push
     * triggers "Returned after changes".
     *
     * @param array<int, int> $latestUnresolvedAtByUser user_id => latest unresolved discussion epoch
     * @param array<int, null|string> $anchorShaByUser user_id => head/commit SHA at the discussion time
     */
    public function syncUnresolvedDiscussions(
        int $mrId,
        array $latestUnresolvedAtByUser,
        array $anchorShaByUser,
        int $now,
    ): void {
        $existingByUser = $this->forMergeRequest($mrId);

        foreach ($latestUnresolvedAtByUser as $uid => $discAt) {
            $existing = $existingByUser[$uid] ?? null;
            $anchorSha = $anchorShaByUser[$uid] ?? null;
            if ($anchorSha === '') {
                $anchorSha = null;
            }

            // Keep previously captured SHA if this is the same discussion time
            // (so subsequent pushes change head_sha without overwriting anchor).
            if (
                $existing !== null
                && $existing['discussion_at'] === $discAt
                && $existing['discussion_sha'] !== null
            ) {
                $anchorSha = $existing['discussion_sha'];
            }

            $this->upsert(
                $mrId,
                $uid,
                $existing['requested_changes_at'] ?? null,
                $existing['requested_changes_sha'] ?? null,
                $discAt,
                $anchorSha,
                $existing['approved_at'] ?? null,
                $now,
            );
        }

        foreach ($existingByUser as $uid => $existing) {
            if ($existing['discussion_at'] !== null && !array_key_exists($uid, $latestUnresolvedAtByUser)) {
                $this->upsert(
                    $mrId,
                    $uid,
                    $existing['requested_changes_at'],
                    $existing['requested_changes_sha'],
                    null,
                    null,
                    $existing['approved_at'],
                    $now,
                );
            }
        }
    }

    public function deleteByMergeRequest(int $mrId): void
    {
        try {
            $this->connection->executeStatement(
                'DELETE FROM user_review_states WHERE merge_request_id = ?',
                [$mrId],
            );
        } catch (TableNotFoundException) {
        }
    }

    /**
     * @return array<int, array{
     *   merge_request_id: int,
     *   user_id: int,
     *   requested_changes_at: null|int,
     *   requested_changes_sha: null|string,
     *   discussion_at: null|int,
     *   discussion_sha: null|string,
     *   approved_at: null|int,
     *   updated_at: int
     * }> Keyed by user_id.
     */
    private function forMergeRequest(int $mrId): array
    {
        try {
            $rows = $this->connection->fetchAllAssociative(
                'SELECT merge_request_id, user_id, requested_changes_at, requested_changes_sha,
                        discussion_at, discussion_sha, approved_at, updated_at
                 FROM user_review_states
                 WHERE merge_request_id = ?',
                [$mrId],
            );
        } catch (TableNotFoundException) {
            return [];
        }

        $out = [];
        foreach ($rows as $row) {
            $hydrated = $this->hydrate($row);
            $out[$hydrated['user_id']] = $hydrated;
        }

        return $out;
    }

    private function upsert(
        int $mrId,
        int $userId,
        null|int $requestedChangesAt,
        null|string $requestedChangesSha,
        null|int $discussionAt,
        null|string $discussionSha,
        null|int $approvedAt,
        int $now,
    ): void {
        try {
            $this->connection->executeStatement(
                'INSERT INTO user_review_states (
                    merge_request_id, user_id, requested_changes_at, requested_changes_sha,
                    discussion_at, discussion_sha, approved_at, updated_at
                 ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                 ON CONFLICT (merge_request_id, user_id) DO UPDATE SET
                    requested_changes_at = excluded.requested_changes_at,
                    requested_changes_sha = excluded.requested_changes_sha,
                    discussion_at = excluded.discussion_at,
                    discussion_sha = excluded.discussion_sha,
                    approved_at = excluded.approved_at,
                    updated_at = excluded.updated_at',
                [
                    $mrId,
                    $userId,
                    PortableTimestamp::toNullableStorage($requestedChangesAt),
                    $requestedChangesSha,
                    PortableTimestamp::toNullableStorage($discussionAt),
                    $discussionSha,
                    PortableTimestamp::toNullableStorage($approvedAt),
                    PortableTimestamp::toStorage($now),
                ],
            );
        } catch (TableNotFoundException) {
        }
    }

    /**
     * @param array<string, mixed> $row
     *
     * @return array{
     *   merge_request_id: int,
     *   user_id: int,
     *   requested_changes_at: null|int,
     *   requested_changes_sha: null|string,
     *   discussion_at: null|int,
     *   discussion_sha: null|string,
     *   approved_at: null|int,
     *   updated_at: int
     * }
     */
    private function hydrate(array $row): array
    {
        return [
            'merge_request_id' => $this->toInt($row['merge_request_id'] ?? 0),
            'user_id' => $this->toInt($row['user_id'] ?? 0),
            'requested_changes_at' => PortableTimestamp::fromStorage($row['requested_changes_at'] ?? null),
            'requested_changes_sha' => $this->toNullableString($row['requested_changes_sha'] ?? null),
            'discussion_at' => PortableTimestamp::fromStorage($row['discussion_at'] ?? null),
            'discussion_sha' => $this->toNullableString($row['discussion_sha'] ?? null),
            'approved_at' => PortableTimestamp::fromStorage($row['approved_at'] ?? null),
            'updated_at' => PortableTimestamp::fromStorage($row['updated_at'] ?? null) ?? 0,
        ];
    }

    private function toInt(mixed $value): int
    {
        if (is_int($value)) {
            return $value;
        }
        if (is_string($value)) {
            return (int) $value;
        }

        return 0;
    }

    private function toNullableString(mixed $value): null|string
    {
        return is_string($value) && $value !== '' ? $value : null;
    }
}
