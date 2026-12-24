<?php

declare(strict_types=1);

namespace App\Review\Infrastructure\Persistence;

use App\Shared\Infrastructure\Persistence\DbRows;
use Doctrine\DBAL\Connection;
use Doctrine\DBAL\Exception\TableNotFoundException;
use Throwable;

use function array_unique;
use function array_values;
use function is_array;
use function is_scalar;
use function json_decode;
use function json_encode;
use function mb_substr;
use function strtolower;
use function trim;

/**
 * Tracks browser sessions actively viewing the dashboard so `RefreshQueueStore`
 * can dynamically prioritize queued MRs for the currently watching user(s).
 *
 * Entries auto-expire after {@see self::TTL_SECONDS} (90s) when heartbeats stop.
 */
final class ActiveWatcherStore
{
    public const TTL_SECONDS = 90;

    public function __construct(private readonly Connection $connection)
    {
    }

    /**
     * Records or refreshes an active watcher's presence and prunes expired entries.
     *
     * @param list<string> $hiddenUsers
     */
    public function heartbeat(
        string $clientId,
        null|int $userId,
        null|string $username,
        array $hiddenUsers,
        int $now,
    ): void {
        $cleanClientId = mb_substr(trim($clientId), 0, 64);
        if ($cleanClientId === '') {
            return;
        }

        $cleanUsername = $username !== null && trim($username) !== ''
            ? mb_substr(trim($username), 0, 128)
            : null;
        $resolvedUserId = $userId !== null && $userId > 0 ? $userId : null;
        if ($resolvedUserId === null && $cleanUsername !== null) {
            $resolvedUserId = $this->lookupUserIdByUsername($cleanUsername);
        }

        $normalizedHidden = [];
        foreach ($hiddenUsers as $entry) {
            $val = trim($entry);
            if ($val !== '') {
                $normalizedHidden[] = $val;
            }
        }
        $hiddenJson = json_encode(array_values(array_unique($normalizedHidden))) ?: '[]';

        try {
            $this->connection->executeStatement(
                'INSERT INTO active_watchers (client_id, user_id, username, hidden_users_json, last_seen_at)
                 VALUES (?, ?, ?, ?, ?)
                 ON CONFLICT (client_id) DO UPDATE SET
                     user_id = excluded.user_id,
                     username = excluded.username,
                     hidden_users_json = excluded.hidden_users_json,
                     last_seen_at = excluded.last_seen_at',
                [$cleanClientId, $resolvedUserId, $cleanUsername, $hiddenJson, $now],
            );
            $this->pruneExpired($now);
        } catch (TableNotFoundException) {
            // Ignore in narrow persistence unit tests that omit optional tables.
        }
    }

    public function remove(string $clientId): void
    {
        $cleanClientId = mb_substr(trim($clientId), 0, 64);
        if ($cleanClientId === '') {
            return;
        }

        try {
            $this->connection->executeStatement(
                'DELETE FROM active_watchers WHERE client_id = ?',
                [$cleanClientId],
            );
        } catch (TableNotFoundException) {
            // Ignore in narrow persistence unit tests.
        }
    }

    public function pruneExpired(int $now): void
    {
        try {
            $this->connection->executeStatement(
                'DELETE FROM active_watchers WHERE last_seen_at < ?',
                [$now - self::TTL_SECONDS],
            );
        } catch (TableNotFoundException) {
            // Ignore in narrow persistence unit tests.
        }
    }

    /**
     * Returns all non-expired active watchers (`last_seen_at >= $now - TTL_SECONDS`).
     *
     * @return list<array{
     *     client_id: string,
     *     user_id: null|int,
     *     username: null|string,
     *     hidden_users: list<string>,
     *     last_seen_at: int,
     * }>
     */
    public function activeWatchers(int $now): array
    {
        $cutoff = $now - self::TTL_SECONDS;
        try {
            $rows = DbRows::list(
                $this->connection,
                'SELECT aw.client_id,
                        COALESCE(aw.user_id, u.id) AS resolved_user_id,
                        COALESCE(aw.username, u.username) AS resolved_username,
                        aw.hidden_users_json,
                        aw.last_seen_at
                 FROM active_watchers aw
                 LEFT JOIN users u ON aw.user_id IS NULL
                     AND aw.username IS NOT NULL
                     AND LOWER(u.username) = LOWER(aw.username)
                 WHERE aw.last_seen_at >= ?
                 ORDER BY aw.last_seen_at DESC, aw.client_id ASC',
                [$cutoff],
            );
        } catch (Throwable) {
            return [];
        }

        $watchers = [];
        foreach ($rows as $row) {
            $uidRaw = $row['resolved_user_id'] ?? null;
            $uid = $uidRaw !== null && (int) $uidRaw > 0 ? (int) $uidRaw : null;
            $unameRaw = $row['resolved_username'] ?? null;
            $uname = $unameRaw !== null && (string) $unameRaw !== '' ? (string) $unameRaw : null;

            $hidden = [];
            $decoded = json_decode((string) ($row['hidden_users_json'] ?? '[]'), true);
            if (is_array($decoded)) {
                foreach ($decoded as $item) {
                    if (is_scalar($item)) {
                        $val = trim((string) $item);
                        if ($val !== '') {
                            $hidden[] = $val;
                        }
                    }
                }
            }

            $watchers[] = [
                'client_id' => (string) ($row['client_id'] ?? ''),
                'user_id' => $uid,
                'username' => $uname,
                'hidden_users' => $hidden,
                'last_seen_at' => (int) ($row['last_seen_at'] ?? 0),
            ];
        }

        return $watchers;
    }

    private function lookupUserIdByUsername(string $username): null|int
    {
        try {
            $val = DbRows::value(
                $this->connection,
                'SELECT id FROM users WHERE LOWER(username) = ? LIMIT 1',
                [strtolower($username)],
            );

            return $val !== null && (int) $val > 0 ? (int) $val : null;
        } catch (Throwable) {
            return null;
        }
    }
}
