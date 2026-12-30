<?php

declare(strict_types=1);

namespace App\Review\Infrastructure\Persistence;

use App\Shared\Infrastructure\Persistence\PortableTimestamp;
use Doctrine\DBAL\Connection;
use Doctrine\DBAL\Exception\TableNotFoundException;

use function array_filter;
use function array_map;
use function array_merge;
use function array_unique;
use function array_values;
use function is_array;
use function is_int;
use function is_string;
use function json_decode;
use function json_encode;

/**
 * Portable DBAL persistence for per-user Kanban clear markers:
 *  - `cleared_at` / `cleared_mr_ids` for the Approved column ("Clear approved")
 *  - `merged_cleared_at` / `merged_cleared_mr_ids` for the Merged column ("Clear merged")
 *
 * Both clear markers are completely independent per user.
 */
final class StandupClearStore
{
    public function __construct(private readonly Connection $connection)
    {
    }

    /**
     * @return null|array{
     *   user_id: int,
     *   cleared_at: null|int,
     *   cleared_mr_ids: list<int>,
     *   merged_cleared_at: null|int,
     *   merged_cleared_mr_ids: list<int>
     * }
     */
    public function getForUser(int $userId): null|array
    {
        try {
            $row = $this->connection->fetchAssociative(
                'SELECT user_id, cleared_at, cleared_mr_ids, merged_cleared_at, merged_cleared_mr_ids
                 FROM standup_clears
                 WHERE user_id = ?',
                [$userId],
            );
        } catch (TableNotFoundException) {
            return null;
        }

        if ($row === false) {
            return null;
        }

        $clearedAt = PortableTimestamp::fromStorage($row['cleared_at'] ?? null);
        $mergedClearedAt = PortableTimestamp::fromStorage($row['merged_cleared_at'] ?? null);
        if ($clearedAt === null && $mergedClearedAt === null) {
            return null;
        }

        return [
            'user_id' => $userId,
            'cleared_at' => $clearedAt,
            'cleared_mr_ids' => $this->decodeIds($row['cleared_mr_ids'] ?? null),
            'merged_cleared_at' => $mergedClearedAt,
            'merged_cleared_mr_ids' => $this->decodeIds($row['merged_cleared_mr_ids'] ?? null),
        ];
    }

    /**
     * Records a "Clear approved" action for `$userId` at `$now` without touching
     * any existing Clear-merged marker.
     *
     * @param list<int> $mrIds
     *
     * @return array{
     *   user_id: int,
     *   cleared_at: int,
     *   cleared_mr_ids: list<int>,
     *   merged_cleared_at: null|int,
     *   merged_cleared_mr_ids: list<int>
     * }
     */
    public function clearForUser(int $userId, array $mrIds, int $now): array
    {
        $existing = $this->getForUser($userId);
        $mergedIds = array_values(array_unique(array_merge(
            $existing['cleared_mr_ids'] ?? [],
            array_map(static fn (int $id): int => $id, $mrIds),
        )));

        $encoded = json_encode($mergedIds);
        $json = $encoded === false ? '[]' : $encoded;

        $this->connection->executeStatement(
            'INSERT INTO standup_clears (user_id, cleared_at, cleared_mr_ids) VALUES (?, ?, ?)
             ON CONFLICT (user_id) DO UPDATE SET
                cleared_at = excluded.cleared_at,
                cleared_mr_ids = excluded.cleared_mr_ids',
            [$userId, PortableTimestamp::toStorage($now), $json],
        );

        return [
            'user_id' => $userId,
            'cleared_at' => $now,
            'cleared_mr_ids' => $mergedIds,
            'merged_cleared_at' => $existing['merged_cleared_at'] ?? null,
            'merged_cleared_mr_ids' => $existing['merged_cleared_mr_ids'] ?? [],
        ];
    }

    /**
     * Records a "Clear merged" action for `$userId` at `$now` without touching
     * any existing Clear-approved marker.
     *
     * @param list<int> $mrIds
     *
     * @return array{
     *   user_id: int,
     *   cleared_at: null|int,
     *   cleared_mr_ids: list<int>,
     *   merged_cleared_at: int,
     *   merged_cleared_mr_ids: list<int>
     * }
     */
    public function clearMergedForUser(int $userId, array $mrIds, int $now): array
    {
        $existing = $this->getForUser($userId);
        $clearedMergedIds = array_values(array_unique(array_merge(
            $existing['merged_cleared_mr_ids'] ?? [],
            array_map(static fn (int $id): int => $id, $mrIds),
        )));

        $encoded = json_encode($clearedMergedIds);
        $json = $encoded === false ? '[]' : $encoded;

        $this->connection->executeStatement(
            'INSERT INTO standup_clears (user_id, cleared_at, cleared_mr_ids, merged_cleared_at, merged_cleared_mr_ids)
             VALUES (?, NULL, ?, ?, ?)
             ON CONFLICT (user_id) DO UPDATE SET
                merged_cleared_at = excluded.merged_cleared_at,
                merged_cleared_mr_ids = excluded.merged_cleared_mr_ids',
            [$userId, '[]', PortableTimestamp::toStorage($now), $json],
        );

        return [
            'user_id' => $userId,
            'cleared_at' => $existing['cleared_at'] ?? null,
            'cleared_mr_ids' => $existing['cleared_mr_ids'] ?? [],
            'merged_cleared_at' => $now,
            'merged_cleared_mr_ids' => $clearedMergedIds,
        ];
    }

    /**
     * Removes a single MR ID from `$userId`'s cleared-approved set (called when
     * the user newly approves an MR after a prior Clear approved click).
     */
    public function unclearMergeRequest(int $userId, int $mrId): void
    {
        $existing = $this->getForUser($userId);
        if ($existing === null) {
            return;
        }

        $remaining = array_values(array_filter(
            $existing['cleared_mr_ids'],
            static fn (int $id): bool => $id !== $mrId,
        ));
        $encoded = json_encode($remaining);
        $json = $encoded === false ? '[]' : $encoded;

        try {
            $this->connection->executeStatement(
                'UPDATE standup_clears SET cleared_mr_ids = ? WHERE user_id = ?',
                [$json, $userId],
            );
        } catch (TableNotFoundException) {
        }
    }

    /**
     * @return list<int>
     */
    private function decodeIds(mixed $raw): array
    {
        if (!is_string($raw) || $raw === '') {
            return [];
        }

        $decoded = json_decode($raw, true);
        if (!is_array($decoded)) {
            return [];
        }

        $out = [];
        foreach ($decoded as $item) {
            if (is_int($item)) {
                $out[] = $item;
            } elseif (is_string($item)) {
                $out[] = (int) $item;
            }
        }

        return array_values(array_unique($out));
    }
}
