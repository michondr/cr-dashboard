<?php

declare(strict_types=1);

namespace App\Review\Infrastructure\Persistence;

use App\Shared\Infrastructure\Persistence\PortableTimestamp;
use Doctrine\DBAL\Connection;
use Doctrine\DBAL\Exception\TableNotFoundException;
use InvalidArgumentException;

use function in_array;
use function is_int;
use function is_string;
use function mb_substr;
use function time;
use function trim;

/**
 * Portable DBAL persistence for shared "Request a column" submissions.
 */
final class ColumnRequestStore
{
    public const STATUS_OPEN = 'open';
    public const STATUS_RESOLVED = 'resolved';
    public const STATUS_DISMISSED = 'dismissed';

    public const VALID_STATUSES = [
        self::STATUS_OPEN,
        self::STATUS_RESOLVED,
        self::STATUS_DISMISSED,
    ];

    public function __construct(private readonly Connection $connection)
    {
    }

    /**
     * @return list<array{
     *   id: int,
     *   column_name: string,
     *   description: string,
     *   requested_by: string,
     *   status: string,
     *   created_at: null|string,
     *   resolved_at: null|string
     * }>
     */
    public function listAll(null|string $status = null): array
    {
        try {
            if ($status !== null) {
                $rows = $this->connection->fetchAllAssociative(
                    'SELECT id, column_name, description, requested_by, status, created_at, resolved_at
                     FROM column_requests
                     WHERE status = ?
                     ORDER BY id DESC',
                    [$status],
                );
            } else {
                $rows = $this->connection->fetchAllAssociative(
                    'SELECT id, column_name, description, requested_by, status, created_at, resolved_at
                     FROM column_requests
                     ORDER BY id DESC',
                );
            }
        } catch (TableNotFoundException) {
            return [];
        }

        $result = [];
        foreach ($rows as $row) {
            $result[] = $this->hydrate($row);
        }

        return $result;
    }

    public function openCount(): int
    {
        try {
            $count = $this->connection->fetchOne(
                'SELECT COUNT(*) FROM column_requests WHERE status = ?',
                [self::STATUS_OPEN],
            );
        } catch (TableNotFoundException) {
            return 0;
        }

        return is_int($count) ? $count : (is_string($count) ? (int) $count : 0);
    }

    /**
     * @return null|array{
     *   id: int,
     *   column_name: string,
     *   description: string,
     *   requested_by: string,
     *   status: string,
     *   created_at: null|string,
     *   resolved_at: null|string
     * }
     */
    public function find(int $id): null|array
    {
        $row = $this->connection->fetchAssociative(
            'SELECT id, column_name, description, requested_by, status, created_at, resolved_at
             FROM column_requests
             WHERE id = ?',
            [$id],
        );

        return $row === false ? null : $this->hydrate($row);
    }

    /**
     * @return array{
     *   id: int,
     *   column_name: string,
     *   description: string,
     *   requested_by: string,
     *   status: string,
     *   created_at: null|string,
     *   resolved_at: null|string
     * }
     */
    public function create(
        string $columnName,
        string $description,
        string $requestedBy = '',
        null|int $now = null,
    ): array {
        $name = mb_substr(trim($columnName), 0, 120);
        $desc = trim($description);
        $author = mb_substr(trim($requestedBy), 0, 120);

        if ($name === '') {
            throw new InvalidArgumentException('Column name is required.');
        }
        if ($desc === '') {
            throw new InvalidArgumentException('Description is required.');
        }

        $at = $now ?? time();
        $createdStorage = PortableTimestamp::toStorage($at);

        $rawId = $this->connection->fetchOne(
            'INSERT INTO column_requests (column_name, description, requested_by, status, created_at, resolved_at)
             VALUES (?, ?, ?, ?, ?, NULL)
             RETURNING id',
            [$name, $desc, $author, self::STATUS_OPEN, $createdStorage],
        );

        $id = is_int($rawId) ? $rawId : (is_string($rawId) ? (int) $rawId : 0);
        $created = $this->find($id);
        if ($created === null) {
            throw new InvalidArgumentException('Failed to load created column request.');
        }

        return $created;
    }

    /**
     * @return null|array{
     *   id: int,
     *   column_name: string,
     *   description: string,
     *   requested_by: string,
     *   status: string,
     *   created_at: null|string,
     *   resolved_at: null|string
     * }
     */
    public function updateStatus(int $id, string $status, null|int $now = null): null|array
    {
        if (!in_array($status, self::VALID_STATUSES, true)) {
            throw new InvalidArgumentException('Invalid column request status: ' . $status);
        }

        $existing = $this->find($id);
        if ($existing === null) {
            return null;
        }

        $at = $now ?? time();
        $resolvedAt = $status === self::STATUS_OPEN ? null : PortableTimestamp::toStorage($at);

        $this->connection->executeStatement(
            'UPDATE column_requests SET status = ?, resolved_at = ? WHERE id = ?',
            [$status, $resolvedAt, $id],
        );

        return $this->find($id);
    }

    public function delete(int $id): bool
    {
        return $this->connection->executeStatement(
            'DELETE FROM column_requests WHERE id = ?',
            [$id],
        ) > 0;
    }

    /**
     * @param array<string, mixed> $row
     *
     * @return array{
     *   id: int,
     *   column_name: string,
     *   description: string,
     *   requested_by: string,
     *   status: string,
     *   created_at: null|string,
     *   resolved_at: null|string
     * }
     */
    private function hydrate(array $row): array
    {
        $idRaw = $row['id'] ?? 0;
        $createdEpoch = PortableTimestamp::fromStorage($row['created_at'] ?? null);
        $resolvedEpoch = PortableTimestamp::fromStorage($row['resolved_at'] ?? null);

        return [
            'id' => is_int($idRaw) ? $idRaw : (int) (is_string($idRaw) ? $idRaw : 0),
            'column_name' => is_string($row['column_name'] ?? null) ? $row['column_name'] : '',
            'description' => is_string($row['description'] ?? null) ? $row['description'] : '',
            'requested_by' => is_string($row['requested_by'] ?? null) ? $row['requested_by'] : '',
            'status' => is_string($row['status'] ?? null) ? $row['status'] : self::STATUS_OPEN,
            'created_at' => PortableTimestamp::toIso($createdEpoch),
            'resolved_at' => PortableTimestamp::toIso($resolvedEpoch),
        ];
    }
}
