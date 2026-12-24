<?php

declare(strict_types=1);

namespace App\Review\Infrastructure\Persistence;

use App\Config\AppConfig;
use App\Shared\Infrastructure\Persistence\DbRows;
use App\Shared\Infrastructure\Persistence\PortableTimestamp;
use Doctrine\DBAL\Connection;
use Doctrine\DBAL\ParameterType;

use function array_intersect_key;
use function array_key_exists;
use function array_keys;
use function array_map;
use function ctype_digit;
use function is_array;
use function is_scalar;
use function json_decode;
use function json_encode;
use function strtolower;
use function time;
use function trim;

/**
 * Persists the DB-backed refresh cycle/queue state in `refresh_queue` plus a
 * handful of `sync_state` keys, and atomically claims/prioritizes queued MRs
 * directly in PostgreSQL using `FOR UPDATE OF rq SKIP LOCKED` + SQL CTEs:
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

    /** Fetching claims older than 5 minutes are assumed orphaned by a crashed worker. */
    public const STALE_LOCK_SECONDS = 300;

    private readonly ActiveWatcherStore $watcherStore;

    public function __construct(
        private readonly Connection $connection,
        null|ActiveWatcherStore $watcherStore = null,
    ) {
        $this->watcherStore = $watcherStore ?? new ActiveWatcherStore($connection);
    }

    /**
     * @param list<string> $excludeUsers
     *
     * @return array{accepted: bool, reason: null|string, mode: string}
     */
    public function requestCycle(
        int $now,
        null|int $userId,
        string $mode = self::MODE_INCREMENTAL,
        array $excludeUsers = [],
    ): array {
        $normalizedMode = $mode === self::MODE_FULL ? self::MODE_FULL : self::MODE_INCREMENTAL;
        $encodedExcludes = $this->encodeExcludeUsers($excludeUsers);

        if ($this->isActive()) {
            $this->setState('refresh_active_user', $userId === null ? '' : (string) $userId);
            if ($excludeUsers !== []) {
                $this->setState('refresh_active_exclude_users', $encodedExcludes);
            }
            if ($normalizedMode === self::MODE_FULL && $this->activeMode() !== self::MODE_FULL) {
                // Queue a full refresh right behind the active incremental cycle
                // so a user clicking "Full refresh" during an incremental run still gets it.
                $this->setState('refresh_requested', '1');
                $this->setState('refresh_requested_user', $userId === null ? '' : (string) $userId);
                $this->setState('refresh_requested_mode', self::MODE_FULL);
                $this->setState('refresh_requested_exclude_users', $encodedExcludes);
            }

            return ['accepted' => true, 'reason' => 'merged', 'mode' => $normalizedMode];
        }

        $this->setState('refresh_requested_user', $userId === null ? '' : (string) $userId);
        $this->setState('refresh_requested_mode', $normalizedMode);
        $this->setState('refresh_requested_exclude_users', $encodedExcludes);
        // Write `refresh_requested = '1'` last so its PostgreSQL NOTIFY trigger
        // fires only after user/mode/exclude_users are committed.
        $this->setState('refresh_requested', '1');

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

    /**
     * @return list<string>
     */
    public function pendingExcludeUsers(): array
    {
        return $this->decodeExcludeUsers($this->getState('refresh_requested_exclude_users'));
    }

    public function clearPending(): void
    {
        $this->connection->executeStatement("DELETE FROM sync_state WHERE key = 'refresh_requested'");
        $this->connection->executeStatement("DELETE FROM sync_state WHERE key = 'refresh_requested_user'");
        $this->connection->executeStatement("DELETE FROM sync_state WHERE key = 'refresh_requested_mode'");
        $this->connection->executeStatement("DELETE FROM sync_state WHERE key = 'refresh_requested_exclude_users'");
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
     * @return list<string>
     */
    public function activeExcludeUsers(): array
    {
        return $this->decodeExcludeUsers($this->getState('refresh_active_exclude_users'));
    }

    /**
     * Starts a cycle: wipes the previous cycle's rows and marks it active.
     *
     * @param list<string> $excludeUsers
     */
    public function beginCycle(
        int $now,
        null|int $userId,
        string $mode = self::MODE_INCREMENTAL,
        array $excludeUsers = [],
    ): void {
        $normalizedMode = $mode === self::MODE_FULL ? self::MODE_FULL : self::MODE_INCREMENTAL;
        $this->connection->executeStatement('DELETE FROM refresh_queue');
        $this->setState('refresh_active', '1');
        $this->setState('refresh_active_user', $userId === null ? '' : (string) $userId);
        $this->setState('refresh_active_mode', $normalizedMode);
        $this->setState('refresh_active_exclude_users', $this->encodeExcludeUsers($excludeUsers));
        $this->setState('refresh_cycle_started_at', (string) $now);
    }

    public function enqueue(int $mrId, bool $isNew, int $now): void
    {
        $this->connection->executeStatement(
            "INSERT INTO refresh_queue (mr_id, is_new, state, enqueued_at, fetching_started_at)
             VALUES (?, ?, 'queued', ?, NULL)
             ON CONFLICT (mr_id) DO NOTHING",
            [$mrId, $isNew, $now],
            [ParameterType::INTEGER, ParameterType::BOOLEAN, ParameterType::INTEGER],
        );
    }

    /**
     * Resets orphaned `fetching` locks older than `$staleAfterSeconds` back to
     * `queued` so a crashed worker never strands an MR indefinitely.
     */
    public function reclaimStaleLocks(int $now, int $staleAfterSeconds = self::STALE_LOCK_SECONDS): int
    {
        $cutoff = $now - $staleAfterSeconds;

        return (int) $this->connection->executeStatement(
            "UPDATE refresh_queue
             SET state = 'queued', fetching_started_at = NULL
             WHERE state = 'fetching'
               AND fetching_started_at IS NOT NULL
               AND fetching_started_at <= ?",
            [$cutoff],
            [ParameterType::INTEGER],
        );
    }

    /**
     * Atomically claims the highest-priority queued job inside a PostgreSQL
     * transaction using `FOR UPDATE OF rq SKIP LOCKED` and transitions it to
     * `fetching` in a single `UPDATE ... RETURNING` statement.
     *
     * @return null|array{mr_id: int, is_new: bool}
     */
    public function claimNextJob(null|int $userId, null|int $now = null): null|array
    {
        $clock = $now ?? time();

        /** @var null|array{mr_id: int, is_new: bool} $claimed */
        $claimed = $this->connection->transactional(function () use ($userId, $clock): null|array {
            $this->reclaimStaleLocks($clock);

            $sql = $this->rankedQueueCteSql() . <<<'SQL'
                ,
                picked AS (
                    SELECT rq.mr_id, rq.is_new
                    FROM refresh_queue rq
                    JOIN ranked r ON r.mr_id = rq.mr_id
                    WHERE rq.state = 'queued'
                    ORDER BY r.rank ASC, r.sort_updated_at DESC, r.enqueued_at ASC, rq.mr_id ASC
                    FOR UPDATE OF rq SKIP LOCKED
                    LIMIT 1
                )
                UPDATE refresh_queue rq
                SET state = 'fetching', fetching_started_at = :claim_now
                FROM picked p
                WHERE rq.mr_id = p.mr_id
                RETURNING rq.mr_id, rq.is_new
                SQL;

            $params = $this->rankedQueueParams($userId, $clock);
            $params['claim_now'] = $clock;

            $row = DbRows::first($this->connection, $sql, $params);
            if ($row === null) {
                return null;
            }

            return [
                'mr_id' => (int) $row['mr_id'],
                'is_new' => (int) $row['is_new'] === 1,
            ];
        });

        return $claimed;
    }

    /**
     * Non-mutating SQL peek of the highest-priority queued job for the active
     * watcher(s), using the exact same PostgreSQL 4-tier ranking CTE as
     * {@see claimNextJob()}.
     *
     * @return null|array{mr_id: int, is_new: bool}
     */
    public function nextQueuedJob(null|int $userId, null|int $now = null): null|array
    {
        $clock = $now ?? time();
        $sql = $this->rankedQueueCteSql() . <<<'SQL'
            SELECT r.mr_id, r.is_new
            FROM ranked r
            ORDER BY r.rank ASC, r.sort_updated_at DESC, r.enqueued_at ASC, r.mr_id ASC
            LIMIT 1
            SQL;

        $row = DbRows::first($this->connection, $sql, $this->rankedQueueParams($userId, $clock));
        if ($row === null) {
            return null;
        }

        return [
            'mr_id' => (int) $row['mr_id'],
            'is_new' => (int) $row['is_new'] === 1,
        ];
    }

    /**
     * Snapshot of every currently-queued job's mr_id, ordered purely in
     * PostgreSQL identically to {@see claimNextJob()}.
     *
     * @return list<int>
     */
    public function orderedQueuedMrIds(null|int $userId, null|int $now = null): array
    {
        $clock = $now ?? time();
        $sql = $this->rankedQueueCteSql() . <<<'SQL'
            SELECT r.mr_id
            FROM ranked r
            ORDER BY r.rank ASC, r.sort_updated_at DESC, r.enqueued_at ASC, r.mr_id ASC
            SQL;

        $rows = DbRows::list($this->connection, $sql, $this->rankedQueueParams($userId, $clock));

        return array_map(
            static fn (array $row): int => (int) $row['mr_id'],
            $rows,
        );
    }

    public function markFetching(int $mrId, null|int $now = null): void
    {
        $this->connection->executeStatement(
            "UPDATE refresh_queue SET state = 'fetching', fetching_started_at = ? WHERE mr_id = ?",
            [$now ?? time(), $mrId],
            [ParameterType::INTEGER, ParameterType::INTEGER],
        );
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
        $this->connection->executeStatement(
            "UPDATE refresh_queue SET state = 'done', fetching_started_at = NULL WHERE mr_id = ?",
            [$mrId],
        );
    }

    public function markFailed(int $mrId): void
    {
        $this->connection->executeStatement(
            "UPDATE refresh_queue SET state = 'failed', fetching_started_at = NULL WHERE mr_id = ?",
            [$mrId],
        );
    }

    public function removeQueued(int $mrId): void
    {
        $this->connection->executeStatement(
            "DELETE FROM refresh_queue WHERE mr_id = ? AND state IN ('queued', 'fetching')",
            [$mrId],
        );
    }

    /**
     * Atomically removes any queued MRs whose cached author is universally
     * hidden across all currently active watchers, returning their MR IDs.
     *
     * @return list<int>
     */
    public function dropUniversallyHiddenQueued(int $now): array
    {
        $hidden = $this->universallyHiddenAuthors($now);
        if ($hidden === []) {
            return [];
        }

        $tokens = array_map(static fn (int|string $k): string => (string) $k, array_keys($hidden));
        $rows = DbRows::list(
            $this->connection,
            <<<'SQL'
            WITH hidden_tokens AS (
                SELECT LOWER(TRIM(val)) AS tok
                FROM jsonb_array_elements_text(CAST(:hidden_json AS JSONB)) AS h(val)
                WHERE TRIM(val) <> ''
            )
            DELETE FROM refresh_queue rq
            USING merge_requests m
            LEFT JOIN users au ON au.id = m.author_id
            WHERE rq.mr_id = m.id
              AND rq.state = 'queued'
              AND (
                  EXISTS (SELECT 1 FROM hidden_tokens ht WHERE ht.tok = CAST(m.author_id AS TEXT))
                  OR (
                      COALESCE(au.username, '') <> ''
                      AND EXISTS (SELECT 1 FROM hidden_tokens ht WHERE ht.tok = LOWER(TRIM(au.username)))
                  )
              )
            RETURNING rq.mr_id
            SQL,
            ['hidden_json' => json_encode($tokens) ?: '[]'],
        );

        return array_map(static fn (array $row): int => (int) $row['mr_id'], $rows);
    }

    /**
     * Computes the set of author keys (both stringified user IDs and lowercase
     * usernames) that are hidden by ALL currently active watchers.
     *
     * - 1 active watcher: returns that watcher's entire hidden-users set.
     * - N active watchers: returns only the intersection (authors hidden by every
     *   active watcher, so no online teammate loses updates they care about).
     * - 0 active watchers: falls back to `refresh_active_exclude_users` if passed
     *   on `POST /api/refresh`, otherwise returns an empty array (skip none).
     *
     * @return array<string, true>
     */
    public function universallyHiddenAuthors(int $now): array
    {
        $watchers = $this->watcherStore->activeWatchers($now);

        $idToUsername = [];
        $usernameToId = [];
        foreach (DbRows::list($this->connection, 'SELECT id, username FROM users') as $u) {
            $uidInt = (int) $u['id'];
            $uname = strtolower(trim((string) ($u['username'] ?? '')));
            if ($uname !== '') {
                $idToUsername[$uidInt] = $uname;
                $usernameToId[$uname] = (string) $uidInt;
            }
        }

        if ($watchers !== []) {
            $intersection = $this->expandHiddenAuthors(
                $watchers[0]['hidden_users'],
                $idToUsername,
                $usernameToId,
            );
            if ($intersection === []) {
                return [];
            }

            foreach ($watchers as $index => $watcher) {
                if ($index === 0) {
                    continue;
                }
                $expanded = $this->expandHiddenAuthors(
                    $watcher['hidden_users'],
                    $idToUsername,
                    $usernameToId,
                );
                if ($expanded === []) {
                    return [];
                }
                $intersection = array_intersect_key($intersection, $expanded);
                if ($intersection === []) {
                    return [];
                }
            }

            return $intersection;
        }

        $fallbackExcludes = $this->activeExcludeUsers();
        if ($fallbackExcludes === []) {
            return [];
        }

        return $this->expandHiddenAuthors($fallbackExcludes, $idToUsername, $usernameToId);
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
        $this->connection->executeStatement("DELETE FROM sync_state WHERE key = 'refresh_active_exclude_users'");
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
     * Pure PostgreSQL CTE computing the 4-tier watcher-aware priority rank for
     * every currently `queued` row in `refresh_queue`, mirroring
     * {@see \App\ReadModel\KanbanClassifier} precedence directly in SQL.
     */
    private function rankedQueueCteSql(): string
    {
        return <<<'SQL'
            WITH active_watchers_raw AS (
                SELECT
                    COALESCE(aw.user_id, u_lookup.id) AS user_id,
                    aw.hidden_users_json
                FROM active_watchers aw
                LEFT JOIN users u_lookup
                    ON aw.user_id IS NULL
                   AND aw.username IS NOT NULL
                   AND aw.username <> ''
                   AND LOWER(u_lookup.username) = LOWER(aw.username)
                WHERE aw.last_seen_at >= :watcher_cutoff
                  AND COALESCE(aw.user_id, u_lookup.id) IS NOT NULL
                  AND COALESCE(aw.user_id, u_lookup.id) > 0
            ),
            effective_watchers AS (
                SELECT user_id, hidden_users_json FROM active_watchers_raw
                UNION ALL
                SELECT CAST(:fallback_user_id AS INTEGER) AS user_id, '[]'::text AS hidden_users_json
                WHERE CAST(:fallback_user_id AS INTEGER) > 0
                  AND NOT EXISTS (SELECT 1 FROM active_watchers_raw)
            ),
            queued_mrs AS (
                SELECT
                    rq.mr_id,
                    rq.is_new,
                    rq.enqueued_at,
                    m.id AS existing_mr_id,
                    m.author_id,
                    au.username AS author_username,
                    m.state AS mr_state,
                    CASE
                        WHEN m.updated_at IS NOT NULL
                            THEN EXTRACT(EPOCH FROM (m.updated_at AT TIME ZONE 'UTC'))::bigint
                        ELSE rq.enqueued_at
                    END AS sort_updated_at,
                    COALESCE(
                        NULLIF(m.head_sha, ''),
                        (
                            SELECT c.sha
                            FROM commits c
                            WHERE c.merge_request_id = m.id
                              AND c.current = TRUE
                              AND c.sha <> ''
                            ORDER BY c.committed_date DESC NULLS LAST, c.id DESC
                            LIMIT 1
                        )
                    ) AS head_sha,
                    (m.state = 'opened') AS is_open,
                    (
                        m.state = 'opened'
                        AND m.created_at IS NOT NULL
                        AND EXTRACT(EPOCH FROM (CAST(:now_ts AS TIMESTAMP) - m.created_at)) > :stale_seconds
                    ) AS is_stale
                FROM refresh_queue rq
                LEFT JOIN merge_requests m ON m.id = rq.mr_id
                LEFT JOIN users au ON au.id = m.author_id
                WHERE rq.state = 'queued'
            ),
            watcher_signals AS (
                SELECT
                    qm.mr_id,
                    qm.author_id,
                    qm.mr_state,
                    qm.is_open,
                    qm.is_stale,
                    qm.head_sha,
                    w.user_id AS watcher_user_id,
                    CASE WHEN qm.is_open AND NOT qm.is_stale THEN 40 ELSE 45 END AS fallback_rank,
                    EXISTS (
                        SELECT 1
                        FROM jsonb_array_elements_text(
                            CASE
                                WHEN w.hidden_users_json ~ '^\s*\[' THEN w.hidden_users_json::jsonb
                                ELSE '[]'::jsonb
                            END
                        ) AS h(val)
                        WHERE LOWER(TRIM(h.val)) <> ''
                          AND LOWER(TRIM(h.val)) IN (
                              CAST(qm.author_id AS TEXT),
                              LOWER(TRIM(COALESCE(qm.author_username, '')))
                          )
                    ) AS is_hidden_for_watcher,
                    GREATEST(
                        (
                            SELECT MAX(a.created_at)
                            FROM approvals a
                            WHERE a.merge_request_id = qm.mr_id AND a.user_id = w.user_id
                        ),
                        urs.approved_at
                    ) AS effective_approved_at,
                    sc.user_id AS standup_user_id,
                    sc.cleared_at AS standup_cleared_at,
                    sc.cleared_mr_ids AS standup_cleared_mr_ids,
                    urs.requested_changes_at,
                    urs.requested_changes_sha,
                    urs.discussion_at,
                    urs.discussion_sha,
                    (
                        SELECT COUNT(*)
                        FROM discussions d
                        WHERE d.merge_request_id = qm.mr_id
                          AND d.user_id = w.user_id
                          AND d.resolved = FALSE
                    ) AS unresolved_count,
                    (
                        SELECT MAX(d.created_at)
                        FROM discussions d
                        WHERE d.merge_request_id = qm.mr_id
                          AND d.user_id = w.user_id
                          AND d.resolved = FALSE
                    ) AS latest_unresolved_at
                FROM queued_mrs qm
                CROSS JOIN effective_watchers w
                LEFT JOIN user_review_states urs
                    ON urs.merge_request_id = qm.mr_id AND urs.user_id = w.user_id
                LEFT JOIN standup_clears sc
                    ON sc.user_id = w.user_id
                WHERE NOT qm.is_new AND qm.existing_mr_id IS NOT NULL
            ),
            watcher_anchors AS (
                SELECT
                    ws.*,
                    CASE
                        WHEN ws.requested_changes_at IS NOT NULL
                             AND (ws.latest_unresolved_at IS NULL OR ws.requested_changes_at >= ws.latest_unresolved_at)
                            THEN ws.requested_changes_at
                        ELSE ws.latest_unresolved_at
                    END AS anchor_at,
                    CASE
                        WHEN ws.requested_changes_at IS NOT NULL
                             AND (ws.latest_unresolved_at IS NULL OR ws.requested_changes_at >= ws.latest_unresolved_at)
                            THEN ws.requested_changes_sha
                        WHEN ws.discussion_sha IS NOT NULL
                             AND (ws.discussion_at IS NULL OR ws.discussion_at = ws.latest_unresolved_at)
                            THEN ws.discussion_sha
                        ELSE NULL
                    END AS anchor_sha,
                    (
                        ws.standup_user_id IS NOT NULL
                        AND ws.effective_approved_at IS NOT NULL
                        AND ws.effective_approved_at <= ws.standup_cleared_at
                        AND (
                            ws.mr_state = 'merged'
                            OR EXISTS (
                                SELECT 1
                                FROM jsonb_array_elements_text(
                                    CASE
                                        WHEN ws.standup_cleared_mr_ids ~ '^\s*\['
                                            THEN ws.standup_cleared_mr_ids::jsonb
                                        ELSE '[]'::jsonb
                                    END
                                ) AS cid(val)
                                WHERE cid.val = CAST(ws.mr_id AS TEXT)
                            )
                        )
                    ) AS is_cleared_standup
                FROM watcher_signals ws
            ),
            watcher_ranks AS (
                SELECT
                    wa.mr_id,
                    CASE
                        WHEN wa.is_open AND wa.author_id = wa.watcher_user_id
                            THEN CASE WHEN wa.is_stale THEN 11 ELSE 10 END
                        WHEN wa.is_hidden_for_watcher
                            THEN wa.fallback_rank
                        WHEN wa.effective_approved_at IS NOT NULL
                            THEN CASE
                                WHEN wa.is_cleared_standup THEN wa.fallback_rank
                                WHEN wa.is_stale THEN 29
                                ELSE 24
                            END
                        WHEN NOT wa.is_open
                            THEN wa.fallback_rank
                        WHEN wa.requested_changes_at IS NOT NULL OR wa.unresolved_count > 0
                            THEN CASE
                                WHEN (
                                    (
                                        wa.head_sha IS NOT NULL
                                        AND wa.anchor_sha IS NOT NULL
                                        AND wa.head_sha <> wa.anchor_sha
                                    )
                                    OR (
                                        wa.anchor_at IS NOT NULL
                                        AND EXISTS (
                                            SELECT 1
                                            FROM commits c
                                            WHERE c.merge_request_id = wa.mr_id
                                              AND c.current = TRUE
                                              AND c.committed_date IS NOT NULL
                                              AND c.committed_date > wa.anchor_at
                                        )
                                    )
                                )
                                    THEN CASE WHEN wa.is_stale THEN 27 ELSE 22 END
                                ELSE CASE WHEN wa.is_stale THEN 26 ELSE 20 END
                            END
                        ELSE CASE WHEN wa.is_stale THEN 28 ELSE 23 END
                    END AS watcher_rank
                FROM watcher_anchors wa
            ),
            ranked AS (
                SELECT
                    qm.mr_id,
                    qm.is_new,
                    qm.enqueued_at,
                    qm.sort_updated_at,
                    CASE
                        WHEN qm.is_new THEN 0
                        WHEN qm.existing_mr_id IS NULL THEN 45
                        ELSE COALESCE(
                            (SELECT MIN(wr.watcher_rank) FROM watcher_ranks wr WHERE wr.mr_id = qm.mr_id),
                            CASE WHEN qm.is_open AND NOT qm.is_stale THEN 40 ELSE 45 END
                        )
                    END AS rank
                FROM queued_mrs qm
            )
            SQL;
    }

    /**
     * @return array<string, int|string>
     */
    private function rankedQueueParams(null|int $fallbackUserId, int $clock): array
    {
        return [
            'watcher_cutoff' => $clock - ActiveWatcherStore::TTL_SECONDS,
            'fallback_user_id' => $fallbackUserId !== null && $fallbackUserId > 0 ? $fallbackUserId : 0,
            'now_ts' => PortableTimestamp::toStorage($clock),
            'stale_seconds' => AppConfig::STALE_DAYS * 86400,
        ];
    }

    /**
     * @param list<string> $entries
     * @param array<int, string> $idToUsername
     * @param array<string, string> $usernameToId
     *
     * @return array<string, true>
     */
    private function expandHiddenAuthors(
        array $entries,
        array $idToUsername,
        array $usernameToId,
    ): array {
        $set = [];
        foreach ($entries as $raw) {
            $key = strtolower(trim($raw));
            if ($key === '') {
                continue;
            }
            $set[$key] = true;
            if (ctype_digit($key) && array_key_exists((int) $key, $idToUsername)) {
                $set[$idToUsername[(int) $key]] = true;
            }
            if (array_key_exists($key, $usernameToId)) {
                $set[$usernameToId[$key]] = true;
            }
        }

        return $set;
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

    /**
     * @param list<string> $excludeUsers
     */
    private function encodeExcludeUsers(array $excludeUsers): string
    {
        $clean = [];
        foreach ($excludeUsers as $entry) {
            $val = trim($entry);
            if ($val !== '') {
                $clean[] = $val;
            }
        }

        return json_encode($clean) ?: '[]';
    }

    /**
     * @return list<string>
     */
    private function decodeExcludeUsers(null|string $raw): array
    {
        if ($raw === null || trim($raw) === '') {
            return [];
        }
        $decoded = json_decode($raw, true);
        if (!is_array($decoded)) {
            return [];
        }
        $out = [];
        foreach ($decoded as $entry) {
            if (is_scalar($entry)) {
                $val = trim((string) $entry);
                if ($val !== '') {
                    $out[] = $val;
                }
            }
        }

        return $out;
    }
}
