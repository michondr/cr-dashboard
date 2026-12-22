<?php

declare(strict_types=1);

namespace App\Review\Infrastructure\Persistence;

use App\ReadModel\Dataset;
use App\ReadModel\DbalDatasetRepository;
use App\ReadModel\KanbanClassifier;
use App\Shared\Infrastructure\Persistence\DbRows;
use Doctrine\DBAL\Connection;
use Doctrine\DBAL\ParameterType;

use function array_key_exists;
use function array_map;
use function min;
use function strtolower;
use function time;
use function trim;
use function usort;

/**
 * Persists the DB-backed refresh cycle/queue state in `refresh_queue` plus a
 * handful of `sync_state` keys, and dynamically prioritizes queued MRs on every
 * dequeue according to currently active watchers:
 *
 *  - Tier 1 (0): Brand-new MRs discovered in GitLab not yet cached (`is_new = true`)
 *  - Tier 2 (10..11): Open MRs authored by any active watcher (non-stale, then stale)
 *  - Tier 3 (20..29): MRs on any active watcher's board from left to right
 *      (excluding hidden users for that watcher; non-stale before stale):
 *        3a. Rejected (20 / 26)
 *        3b. Needs my review — Returned after changes (22 / 27), then untouched (23 / 28)
 *        3c. Approved (Standup) (24 / 29)
 *  - Tier 4 (40..45): Remaining queued MRs (non-stale open first, then stale/rest)
 */
final class RefreshQueueStore
{
    public const MODE_INCREMENTAL = 'incremental';
    public const MODE_FULL = 'full';

    private readonly ActiveWatcherStore $watcherStore;
    private readonly DbalDatasetRepository $datasetRepository;
    private readonly UserReviewStateStore $reviewStateStore;
    private readonly StandupClearStore $standupClearStore;
    private readonly KanbanClassifier $kanbanClassifier;

    public function __construct(
        private readonly Connection $connection,
        null|ActiveWatcherStore $watcherStore = null,
        null|UserReviewStateStore $reviewStateStore = null,
        null|StandupClearStore $standupClearStore = null,
        null|KanbanClassifier $kanbanClassifier = null,
    ) {
        $this->watcherStore = $watcherStore ?? new ActiveWatcherStore($connection);
        $this->datasetRepository = new DbalDatasetRepository($connection);
        $this->reviewStateStore = $reviewStateStore ?? new UserReviewStateStore($connection);
        $this->standupClearStore = $standupClearStore ?? new StandupClearStore($connection);
        $this->kanbanClassifier = $kanbanClassifier ?? new KanbanClassifier();
    }

    /**
     * @return array{accepted: bool, reason: null|string, mode: string}
     */
    public function requestCycle(int $now, null|int $userId, string $mode = self::MODE_INCREMENTAL): array
    {
        $normalizedMode = $mode === self::MODE_FULL ? self::MODE_FULL : self::MODE_INCREMENTAL;

        if ($this->isActive()) {
            $this->setState('refresh_active_user', $userId === null ? '' : (string) $userId);
            if ($normalizedMode === self::MODE_FULL && $this->activeMode() !== self::MODE_FULL) {
                // Queue a full refresh right behind the active incremental cycle
                // so a user clicking "Full refresh" during an incremental run still gets it.
                $this->setState('refresh_requested', '1');
                $this->setState('refresh_requested_user', $userId === null ? '' : (string) $userId);
                $this->setState('refresh_requested_mode', self::MODE_FULL);
            }

            return ['accepted' => true, 'reason' => 'merged', 'mode' => $normalizedMode];
        }

        $this->setState('refresh_requested', '1');
        $this->setState('refresh_requested_user', $userId === null ? '' : (string) $userId);
        $this->setState('refresh_requested_mode', $normalizedMode);

        return ['accepted' => true, 'reason' => 'queued', 'mode' => $normalizedMode];
    }

    public function hasPendingRequest(): bool
    {
        return $this->getState('refresh_requested') === '1';
    }

    public function pendingUserId(): null|int
    {
        $value = $this->getState('refresh_requested_user');

        return $value === null || $value === '' ? null : (int) $value;
    }

    public function pendingMode(): string
    {
        $value = $this->getState('refresh_requested_mode');

        return $value === self::MODE_FULL ? self::MODE_FULL : self::MODE_INCREMENTAL;
    }

    public function clearPending(): void
    {
        $this->connection->executeStatement("DELETE FROM sync_state WHERE key = 'refresh_requested'");
        $this->connection->executeStatement("DELETE FROM sync_state WHERE key = 'refresh_requested_user'");
        $this->connection->executeStatement("DELETE FROM sync_state WHERE key = 'refresh_requested_mode'");
    }

    public function isActive(): bool
    {
        return $this->getState('refresh_active') === '1';
    }

    public function activeUserId(): null|int
    {
        $value = $this->getState('refresh_active_user');

        return $value === null || $value === '' ? null : (int) $value;
    }

    public function activeMode(): string
    {
        $value = $this->getState('refresh_active_mode');

        return $value === self::MODE_FULL ? self::MODE_FULL : self::MODE_INCREMENTAL;
    }

    /**
     * Starts a cycle: wipes the previous cycle's rows and marks it active.
     */
    public function beginCycle(int $now, null|int $userId, string $mode = self::MODE_INCREMENTAL): void
    {
        $normalizedMode = $mode === self::MODE_FULL ? self::MODE_FULL : self::MODE_INCREMENTAL;
        $this->connection->executeStatement('DELETE FROM refresh_queue');
        $this->setState('refresh_active', '1');
        $this->setState('refresh_active_user', $userId === null ? '' : (string) $userId);
        $this->setState('refresh_active_mode', $normalizedMode);
        $this->setState('refresh_cycle_started_at', (string) $now);
    }

    public function enqueue(int $mrId, bool $isNew, int $now): void
    {
        $this->connection->executeStatement(
            "INSERT INTO refresh_queue (mr_id, is_new, state, enqueued_at) VALUES (?, ?, 'queued', ?)
             ON CONFLICT (mr_id) DO NOTHING",
            [$mrId, $isNew, $now],
            [ParameterType::INTEGER, ParameterType::BOOLEAN, ParameterType::INTEGER],
        );
    }

    /**
     * Dynamically picks the highest-priority queued job for the active watcher(s)
     * (falling back to `$userId` when no active watchers are registered).
     *
     * @return null|array{mr_id: int, is_new: bool}
     */
    public function nextQueuedJob(null|int $userId, null|int $now = null): null|array
    {
        $rows = $this->fetchOrderedQueuedRows($userId, $now);
        if ($rows === []) {
            return null;
        }

        return ['mr_id' => (int) $rows[0]['mr_id'], 'is_new' => (bool) $rows[0]['is_new']];
    }

    /**
     * Snapshot of every currently-queued job's mr_id, ordered exactly as
     * `nextQueuedJob()` would pop them.
     *
     * @return list<int>
     */
    public function orderedQueuedMrIds(null|int $userId, null|int $now = null): array
    {
        return array_map(
            static fn (array $row): int => (int) $row['mr_id'],
            $this->fetchOrderedQueuedRows($userId, $now),
        );
    }

    public function markFetching(int $mrId): void
    {
        $this->connection->executeStatement("UPDATE refresh_queue SET state = 'fetching' WHERE mr_id = ?", [$mrId]);
    }

    public function recordProgress(int $mrId, int $done, int $expected): void
    {
        $this->connection->executeStatement(
            'UPDATE refresh_queue SET requests_done = ?, requests_expected = ? WHERE mr_id = ?',
            [$done, $expected, $mrId],
        );
    }

    public function markDone(int $mrId): void
    {
        $this->connection->executeStatement("UPDATE refresh_queue SET state = 'done' WHERE mr_id = ?", [$mrId]);
    }

    public function markFailed(int $mrId): void
    {
        $this->connection->executeStatement("UPDATE refresh_queue SET state = 'failed' WHERE mr_id = ?", [$mrId]);
    }

    public function totalCount(): int
    {
        return (int) DbRows::value($this->connection, 'SELECT COUNT(*) FROM refresh_queue');
    }

    public function doneCount(): int
    {
        return (int) DbRows::value(
            $this->connection,
            "SELECT COUNT(*) FROM refresh_queue WHERE state IN ('done', 'failed')",
        );
    }

    public function endCycle(int $now): void
    {
        $this->connection->executeStatement("DELETE FROM sync_state WHERE key = 'refresh_active'");
        $this->connection->executeStatement("DELETE FROM sync_state WHERE key = 'refresh_active_user'");
        $this->connection->executeStatement("DELETE FROM sync_state WHERE key = 'refresh_active_mode'");
    }

    /**
     * @return array{active: bool, total: int, done: int, mode: string}
     */
    public function status(): array
    {
        return [
            'active' => $this->isActive(),
            'total' => $this->totalCount(),
            'done' => $this->doneCount(),
            'mode' => $this->isActive() ? $this->activeMode() : self::MODE_INCREMENTAL,
        ];
    }

    /**
     * @return list<array{mr_id: int, is_new: bool, enqueued_at: int, updated_at: int, rank: int}>
     */
    private function fetchOrderedQueuedRows(null|int $fallbackUserId, null|int $now = null): array
    {
        $rawRows = DbRows::list(
            $this->connection,
            "SELECT rq.mr_id AS mr_id, rq.is_new AS is_new, rq.enqueued_at AS enqueued_at
             FROM refresh_queue rq
             WHERE rq.state = 'queued'",
        );
        if ($rawRows === []) {
            return [];
        }

        $clock = $now ?? time();
        $dataset = $this->datasetRepository->load();

        $mrsById = [];
        foreach ($dataset->mrs as $mr) {
            $mrsById[(int) $mr['id']] = $mr;
        }
        $usernamesById = [];
        foreach ($dataset->users as $user) {
            $usernamesById[(int) $user['id']] = strtolower((string) ($user['username'] ?? ''));
        }

        $watchers = $this->resolveEffectiveWatchers($fallbackUserId, $clock);

        $watcherContexts = [];
        foreach ($watchers as $watcher) {
            $uid = $watcher['user_id'];
            $hiddenSet = [];
            foreach ($watcher['hidden_users'] as $entry) {
                $norm = strtolower(trim($entry));
                if ($norm !== '') {
                    $hiddenSet[$norm] = true;
                }
            }
            $watcherContexts[] = [
                'user_id' => $uid,
                'hidden' => $hiddenSet,
                'review_states' => $this->reviewStateStore->forUser($uid),
                'standup_clear' => $this->standupClearStore->getForUser($uid),
            ];
        }

        $items = [];
        foreach ($rawRows as $row) {
            $mrId = (int) $row['mr_id'];
            $isNew = (bool) $row['is_new'];
            $enqueuedAt = (int) $row['enqueued_at'];
            $mr = $mrsById[$mrId] ?? null;
            $updatedAt = $mr !== null && $mr['updated_at'] !== null
                ? (int) $mr['updated_at']
                : $enqueuedAt;

            $rank = $this->computePriorityRank(
                $isNew,
                $mr,
                $dataset,
                $usernamesById,
                $watcherContexts,
                $clock,
            );

            $items[] = [
                'mr_id' => $mrId,
                'is_new' => $isNew,
                'enqueued_at' => $enqueuedAt,
                'updated_at' => $updatedAt,
                'rank' => $rank,
            ];
        }

        usort($items, static function (array $a, array $b): int {
            if ($a['rank'] !== $b['rank']) {
                return $a['rank'] <=> $b['rank'];
            }
            if ($a['updated_at'] !== $b['updated_at']) {
                return $b['updated_at'] <=> $a['updated_at'];
            }
            if ($a['enqueued_at'] !== $b['enqueued_at']) {
                return $a['enqueued_at'] <=> $b['enqueued_at'];
            }

            return $a['mr_id'] <=> $b['mr_id'];
        });

        return $items;
    }

    /**
     * @return list<array{user_id: int, hidden_users: list<string>}>
     */
    private function resolveEffectiveWatchers(null|int $fallbackUserId, int $clock): array
    {
        $active = $this->watcherStore->activeWatchers($clock);
        $resolved = [];
        foreach ($active as $watcher) {
            if ($watcher['user_id'] !== null && $watcher['user_id'] > 0) {
                $resolved[] = [
                    'user_id' => $watcher['user_id'],
                    'hidden_users' => $watcher['hidden_users'],
                ];
            }
        }

        if ($resolved === [] && $fallbackUserId !== null && $fallbackUserId > 0) {
            $resolved[] = [
                'user_id' => $fallbackUserId,
                'hidden_users' => [],
            ];
        }

        return $resolved;
    }

    /**
     * @param null|array<string, int|float|string|null> $mr
     * @param array<int, string> $usernamesById
     * @param list<array{
     *   user_id: int,
     *   hidden: array<string, true>,
     *   review_states: array<int, array{
     *     merge_request_id: int,
     *     user_id: int,
     *     requested_changes_at: null|int,
     *     requested_changes_sha: null|string,
     *     discussion_at: null|int,
     *     discussion_sha: null|string,
     *     approved_at: null|int,
     *     updated_at: int
     *   }>,
     *   standup_clear: null|array{user_id: int, cleared_at: int, cleared_mr_ids: list<int>}
     * }> $watcherContexts
     */
    private function computePriorityRank(
        bool $isNew,
        null|array $mr,
        Dataset $dataset,
        array $usernamesById,
        array $watcherContexts,
        int $clock,
    ): int {
        // Tier 1: brand-new MRs not yet loaded on the dashboard
        if ($isNew) {
            return 0;
        }
        if ($mr === null) {
            return 45;
        }

        $isOpen = (string) ($mr['state'] ?? '') === 'opened';
        $isStale = KanbanClassifier::isStale($mr, $clock);
        $fallbackRank = $isOpen && !$isStale ? 40 : 45;

        if ($watcherContexts === []) {
            return $fallbackRank;
        }

        $mrId = (int) $mr['id'];
        $authorId = (int) ($mr['author_id'] ?? 0);
        $authorUsername = $usernamesById[$authorId] ?? '';
        $bestRank = $fallbackRank;

        foreach ($watcherContexts as $ctx) {
            $watcherUserId = $ctx['user_id'];

            // Tier 2: open MRs authored by a currently watching user (non-stale first, then stale)
            if ($isOpen && $authorId === $watcherUserId) {
                $bestRank = min($bestRank, $isStale ? 11 : 10);
                continue;
            }

            // Hidden authors for this watcher drop to Tier 4 for this watcher
            if (
                array_key_exists((string) $authorId, $ctx['hidden'])
                || ($authorUsername !== '' && array_key_exists($authorUsername, $ctx['hidden']))
            ) {
                continue;
            }

            // Tier 3: MRs visible on this watcher's Kanban board left-to-right
            $classified = $this->kanbanClassifier->classify(
                $mr,
                $dataset,
                $watcherUserId,
                $ctx['review_states'][$mrId] ?? null,
                $ctx['standup_clear'],
                $clock,
                true,
            );

            $watcherRank = match ($classified['bucket']) {
                KanbanClassifier::BUCKET_REJECTED => $isStale ? 26 : 20,
                KanbanClassifier::BUCKET_NEEDS_REVIEW => $classified['returned_after_changes']
                    ? ($isStale ? 27 : 22)
                    : ($isStale ? 28 : 23),
                KanbanClassifier::BUCKET_APPROVED => $isStale ? 29 : 24,
                default => $fallbackRank,
            };

            $bestRank = min($bestRank, $watcherRank);
        }

        return $bestRank;
    }

    private function getState(string $key): null|string
    {
        $value = DbRows::value($this->connection, 'SELECT value FROM sync_state WHERE key = ?', [$key]);

        return $value === null ? null : (string) $value;
    }

    private function setState(string $key, string $value): void
    {
        $this->connection->executeStatement(
            'INSERT INTO sync_state (key, value) VALUES (?, ?)
             ON CONFLICT (key) DO UPDATE SET value = excluded.value',
            [$key, $value],
        );
    }
}
