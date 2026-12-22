<?php

declare(strict_types=1);

namespace App\ReadModel;

use App\Config\AppConfig;

use function in_array;
use function is_string;
use function max;

/**
 * Pure, deterministic per-reviewer Kanban classification engine.
 *
 * Strict precedence for a selected reviewer U on MR M (author != U):
 *  1. Approved (Standup): U approved M (overrides open discussions / prior
 *     rejections) — including already-merged or stale MRs — unless cleared by U
 *     via "Clear approved" at or after the approval timestamp.
 *  2. Returned after changes (pinned at top of Needs my review): open non-stale
 *     M (or stale when `$includeStale` is true), not approved by U, U previously
 *     requested changes OR started an unresolved discussion, AND a newer commit
 *     SHA arrived afterward.
 *  3. Rejected (waiting for fixes): open M, not approved by U, U requested
 *     changes OR started an unresolved discussion, AND no newer commit SHA
 *     has arrived yet.
 *  4. Needs my review (untouched): remaining open non-stale MRs (stale MRs older
 *     than {@see AppConfig::STALE_DAYS} are excluded by default unless
 *     `$includeStale` is true).
 */
final class KanbanClassifier
{
    public const BUCKET_REJECTED = 'rejected';
    public const BUCKET_NEEDS_REVIEW = 'needs_review';
    public const BUCKET_APPROVED = 'approved';
    public const BUCKET_APPROVED_CLEARED = 'approved_cleared';
    public const BUCKET_AUTHORED = 'authored';

    /**
     * An open MR is stale once its age exceeds {@see AppConfig::STALE_DAYS} (60 days).
     *
     * @param array<string, int|float|string|null> $mr
     */
    public static function isStale(array $mr, int $now): bool
    {
        return (string) ($mr['state'] ?? '') === 'opened'
            && ($now - (int) ($mr['created_at'] ?? 0)) > (AppConfig::STALE_DAYS * 86400);
    }

    /**
     * Resolves an MR's current head commit SHA from `merge_requests.head_sha`
     * with fallback to the newest current commit in the dataset.
     *
     * @param array<string, int|float|string|null> $mr
     */
    public function headShaFor(array $mr, Dataset $dataset): null|string
    {
        $stored = $mr['head_sha'] ?? null;
        if (is_string($stored) && $stored !== '') {
            return $stored;
        }

        $mrId = (int) $mr['id'];
        $bestSha = null;
        $bestDate = null;
        foreach ($dataset->commits as $commit) {
            if ((int) $commit['merge_request_id'] !== $mrId) {
                continue;
            }
            if ((int) ($commit['current'] ?? 0) !== 1) {
                continue;
            }
            $sha = (string) ($commit['sha'] ?? '');
            if ($sha === '') {
                continue;
            }
            $date = $commit['committed_date'] === null ? null : (int) $commit['committed_date'];
            if ($bestSha === null || ($date !== null && ($bestDate === null || $date >= $bestDate))) {
                $bestSha = $sha;
                $bestDate = $date;
            }
        }

        return $bestSha;
    }

    /**
     * Classifies a single MR for `$userId`.
     *
     * @param array<string, int|float|string|null> $mr
     * @param null|array{
     *   merge_request_id: int,
     *   user_id: int,
     *   requested_changes_at: null|int,
     *   requested_changes_sha: null|string,
     *   discussion_at: null|int,
     *   discussion_sha: null|string,
     *   approved_at: null|int,
     *   updated_at: int
     * } $reviewState
     * @param null|array{user_id: int, cleared_at: int, cleared_mr_ids: list<int>} $standupClear
     *
     * @return array{
     *   bucket: null|string,
     *   returned_after_changes: bool,
     *   new_commits_since_review: int,
     *   head_sha: null|string,
     *   reviewer_requested_changes: bool,
     *   user_unresolved_discussions: int,
     *   approved_by_user: bool
     * }
     */
    public function classify(
        array $mr,
        Dataset $dataset,
        int $userId,
        null|array $reviewState = null,
        null|array $standupClear = null,
        null|int $now = null,
        bool $includeStale = false,
    ): array {
        $mrId = (int) $mr['id'];
        $state = (string) $mr['state'];
        $authorId = (int) $mr['author_id'];
        $headSha = $this->headShaFor($mr, $dataset);
        $isStale = $now !== null && self::isStale($mr, $now);

        $userUnresolvedCount = 0;
        $latestUnresolvedAt = null;
        foreach ($dataset->discussions as $discussion) {
            if ((int) $discussion['merge_request_id'] !== $mrId) {
                continue;
            }
            if ((int) $discussion['user_id'] !== $userId) {
                continue;
            }
            if ((int) ($discussion['resolved'] ?? 1) !== 0) {
                continue;
            }
            $userUnresolvedCount++;
            $createdAt = (int) $discussion['created_at'];
            if ($latestUnresolvedAt === null || $createdAt > $latestUnresolvedAt) {
                $latestUnresolvedAt = $createdAt;
            }
        }

        $requestedChangesAt = $reviewState['requested_changes_at'] ?? null;
        $requestedChangesSha = $reviewState['requested_changes_sha'] ?? null;

        if ($authorId === $userId) {
            return [
                'bucket' => $state === 'opened' ? self::BUCKET_AUTHORED : null,
                'returned_after_changes' => false,
                'new_commits_since_review' => 0,
                'head_sha' => $headSha,
                'reviewer_requested_changes' => false,
                'user_unresolved_discussions' => $userUnresolvedCount,
                'approved_by_user' => false,
            ];
        }

        // Rule 1 (Strict highest precedence): Approved (Standup).
        // Overrides open discussions or earlier change requests, and retains
        // already-merged MRs until the user clicks "Clear approved".
        $effectiveApprovedAt = $this->effectiveApprovedAt($dataset, $mrId, $userId, $reviewState);
        if ($effectiveApprovedAt !== null) {
            $cleared = $this->isClearedFromStandup($mrId, $state, $effectiveApprovedAt, $standupClear);

            return [
                'bucket' => $cleared ? self::BUCKET_APPROVED_CLEARED : self::BUCKET_APPROVED,
                'returned_after_changes' => false,
                'new_commits_since_review' => 0,
                'head_sha' => $headSha,
                'reviewer_requested_changes' => false,
                'user_unresolved_discussions' => $userUnresolvedCount,
                'approved_by_user' => true,
            ];
        }

        // Only open MRs can be Rejected or Needs my review.
        if ($state !== 'opened') {
            return [
                'bucket' => null,
                'returned_after_changes' => false,
                'new_commits_since_review' => 0,
                'head_sha' => $headSha,
                'reviewer_requested_changes' => $requestedChangesAt !== null,
                'user_unresolved_discussions' => $userUnresolvedCount,
                'approved_by_user' => false,
            ];
        }

        $hasNegativeSignal = $requestedChangesAt !== null || $userUnresolvedCount > 0;
        if ($hasNegativeSignal) {
            [$anchorAt, $anchorSha] = $this->resolveNegativeAnchor(
                $requestedChangesAt,
                $requestedChangesSha,
                $latestUnresolvedAt,
                $reviewState,
            );

            $commitsAfterAnchor = $this->countCurrentCommitsAfter($dataset, $mrId, $anchorAt);
            $shaChanged = $headSha !== null && $anchorSha !== null && $headSha !== $anchorSha;

            // Rule 2: Returned after changes (pinned at top of Needs my review).
            // Stale MRs do not require review/approval unless explicitly included.
            if ($shaChanged || $commitsAfterAnchor > 0) {
                if ($isStale && !$includeStale) {
                    return [
                        'bucket' => null,
                        'returned_after_changes' => false,
                        'new_commits_since_review' => 0,
                        'head_sha' => $headSha,
                        'reviewer_requested_changes' => $requestedChangesAt !== null,
                        'user_unresolved_discussions' => $userUnresolvedCount,
                        'approved_by_user' => false,
                    ];
                }

                return [
                    'bucket' => self::BUCKET_NEEDS_REVIEW,
                    'returned_after_changes' => true,
                    'new_commits_since_review' => $commitsAfterAnchor > 0 ? $commitsAfterAnchor : 1,
                    'head_sha' => $headSha,
                    'reviewer_requested_changes' => $requestedChangesAt !== null,
                    'user_unresolved_discussions' => $userUnresolvedCount,
                    'approved_by_user' => false,
                ];
            }

            // Rule 3: Rejected (waiting for fixes).
            return [
                'bucket' => self::BUCKET_REJECTED,
                'returned_after_changes' => false,
                'new_commits_since_review' => 0,
                'head_sha' => $headSha,
                'reviewer_requested_changes' => $requestedChangesAt !== null,
                'user_unresolved_discussions' => $userUnresolvedCount,
                'approved_by_user' => false,
            ];
        }

        // Rule 4: Needs my review (untouched).
        // Stale MRs do not require review/approval by default unless toggled on.
        if ($isStale && !$includeStale) {
            return [
                'bucket' => null,
                'returned_after_changes' => false,
                'new_commits_since_review' => 0,
                'head_sha' => $headSha,
                'reviewer_requested_changes' => false,
                'user_unresolved_discussions' => 0,
                'approved_by_user' => false,
            ];
        }

        return [
            'bucket' => self::BUCKET_NEEDS_REVIEW,
            'returned_after_changes' => false,
            'new_commits_since_review' => 0,
            'head_sha' => $headSha,
            'reviewer_requested_changes' => false,
            'user_unresolved_discussions' => 0,
            'approved_by_user' => false,
        ];
    }

    /**
     * @param null|array{
     *   merge_request_id: int,
     *   user_id: int,
     *   requested_changes_at: null|int,
     *   requested_changes_sha: null|string,
     *   discussion_at: null|int,
     *   discussion_sha: null|string,
     *   approved_at: null|int,
     *   updated_at: int
     * } $reviewState
     */
    private function effectiveApprovedAt(
        Dataset $dataset,
        int $mrId,
        int $userId,
        null|array $reviewState,
    ): null|int {
        $fromApprovals = null;
        foreach ($dataset->approvals as $approval) {
            if ((int) $approval['merge_request_id'] !== $mrId || (int) $approval['user_id'] !== $userId) {
                continue;
            }
            $at = (int) $approval['created_at'];
            if ($fromApprovals === null || $at > $fromApprovals) {
                $fromApprovals = $at;
            }
        }

        $fromState = $reviewState['approved_at'] ?? null;
        if ($fromApprovals === null) {
            return $fromState;
        }
        if ($fromState === null) {
            return $fromApprovals;
        }

        return max($fromApprovals, $fromState);
    }

    /**
     * @param null|array{user_id: int, cleared_at: int, cleared_mr_ids: list<int>} $standupClear
     */
    private function isClearedFromStandup(
        int $mrId,
        string $state,
        int $approvedAt,
        null|array $standupClear,
    ): bool {
        if ($standupClear === null) {
            return false;
        }

        // Any approval recorded strictly after the last Clear approved click
        // is always shown in Standup Approved.
        if ($approvedAt > $standupClear['cleared_at']) {
            return false;
        }

        // Merged MRs approved at or before `cleared_at` are cleared, as are any
        // open MRs explicitly present on the Standup column when Clear was clicked.
        return $state === 'merged' || in_array($mrId, $standupClear['cleared_mr_ids'], true);
    }

    /**
     * Selects the anchor timestamp and head SHA of the reviewer's most recent
     * negative action (native Request changes vs. unresolved discussion).
     *
     * @param null|array{
     *   merge_request_id: int,
     *   user_id: int,
     *   requested_changes_at: null|int,
     *   requested_changes_sha: null|string,
     *   discussion_at: null|int,
     *   discussion_sha: null|string,
     *   approved_at: null|int,
     *   updated_at: int
     * } $reviewState
     *
     * @return array{0: null|int, 1: null|string}
     */
    private function resolveNegativeAnchor(
        null|int $requestedChangesAt,
        null|string $requestedChangesSha,
        null|int $latestUnresolvedAt,
        null|array $reviewState,
    ): array {
        if (
            $requestedChangesAt !== null
            && ($latestUnresolvedAt === null || $requestedChangesAt >= $latestUnresolvedAt)
        ) {
            return [$requestedChangesAt, $requestedChangesSha];
        }

        $discussionSha = null;
        if (
            $reviewState !== null
            && $reviewState['discussion_sha'] !== null
            && ($reviewState['discussion_at'] === null || $reviewState['discussion_at'] === $latestUnresolvedAt)
        ) {
            $discussionSha = $reviewState['discussion_sha'];
        }

        return [$latestUnresolvedAt, $discussionSha];
    }

    private function countCurrentCommitsAfter(Dataset $dataset, int $mrId, null|int $anchorAt): int
    {
        if ($anchorAt === null) {
            return 0;
        }

        $count = 0;
        foreach ($dataset->commits as $commit) {
            if ((int) $commit['merge_request_id'] !== $mrId) {
                continue;
            }
            if ((int) ($commit['current'] ?? 0) !== 1) {
                continue;
            }
            $committedDate = $commit['committed_date'];
            if ($committedDate !== null && (int) $committedDate > $anchorAt) {
                $count++;
            }
        }

        return $count;
    }
}
