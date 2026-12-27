<?php

declare(strict_types=1);

namespace App\Review\Infrastructure\Persistence;

use App\Review\Domain\MergeRequest\MergeRequestRepository;
use App\Shared\Infrastructure\Persistence\DbRows;
use App\Shared\Infrastructure\Persistence\PortableTimestamp;
use Doctrine\DBAL\Connection;
use Doctrine\DBAL\ParameterType;

/**
 * DBAL-backed {@see MergeRequestRepository}. Timestamps cross the epoch
 * (app) / UTC timestamp boundary here; booleans are bound explicitly for
 * PostgreSQL compatibility.
 */
final class DbalMergeRequestRepository implements MergeRequestRepository
{
    private const TIMESTAMP_COLUMNS = ['created_at', 'merged_at', 'closed_at', 'updated_at'];

    public function __construct(private readonly Connection $connection)
    {
    }

    public function upsert(array $mr): void
    {
        $this->connection->executeStatement(
            'INSERT INTO merge_requests (
                id, iid, project_id, title, description, author_id, state, draft,
                created_at, merged_at, closed_at, updated_at, web_url,
                merge_status, has_conflicts, labels, head_sha,
                target_branch, source_branch, commits_behind_target
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT (id) DO UPDATE SET
                iid = excluded.iid, project_id = excluded.project_id,
                title = excluded.title, description = excluded.description,
                author_id = excluded.author_id, state = excluded.state,
                draft = excluded.draft, created_at = excluded.created_at,
                merged_at = excluded.merged_at, closed_at = excluded.closed_at,
                updated_at = excluded.updated_at, web_url = excluded.web_url,
                merge_status = excluded.merge_status,
                has_conflicts = excluded.has_conflicts, labels = excluded.labels,
                head_sha = COALESCE(excluded.head_sha, merge_requests.head_sha),
                target_branch = COALESCE(excluded.target_branch, merge_requests.target_branch),
                source_branch = COALESCE(excluded.source_branch, merge_requests.source_branch),
                commits_behind_target = COALESCE(
                    excluded.commits_behind_target,
                    merge_requests.commits_behind_target
                )',
            [
                (int) ($mr['id'] ?? 0),
                (int) ($mr['iid'] ?? 0),
                (int) ($mr['project_id'] ?? 0),
                (string) ($mr['title'] ?? ''),
                $mr['description'] ?? null,
                (int) ($mr['author_id'] ?? 0),
                (string) ($mr['state'] ?? ''),
                ((int) ($mr['draft'] ?? 0)) !== 0,
                PortableTimestamp::toStorage((int) ($mr['created_at'] ?? 0)),
                $this->nullableTimestamp($mr, 'merged_at'),
                $this->nullableTimestamp($mr, 'closed_at'),
                PortableTimestamp::toStorage((int) ($mr['updated_at'] ?? 0)),
                $mr['web_url'] ?? null,
                (string) ($mr['merge_status'] ?? ''),
                ((int) ($mr['has_conflicts'] ?? 0)) !== 0,
                (string) ($mr['labels'] ?? '[]'),
                $mr['head_sha'] ?? null,
                $mr['target_branch'] ?? null,
                $mr['source_branch'] ?? null,
                ($mr['commits_behind_target'] ?? null) === null ? null : (int) $mr['commits_behind_target'],
            ],
            [
                ParameterType::INTEGER,
                ParameterType::INTEGER,
                ParameterType::INTEGER,
                ParameterType::STRING,
                ParameterType::STRING,
                ParameterType::INTEGER,
                ParameterType::STRING,
                ParameterType::BOOLEAN,
                ParameterType::STRING,
                ParameterType::STRING,
                ParameterType::STRING,
                ParameterType::STRING,
                ParameterType::STRING,
                ParameterType::STRING,
                ParameterType::BOOLEAN,
                ParameterType::STRING,
                ParameterType::STRING,
                ParameterType::STRING,
                ParameterType::STRING,
                ParameterType::INTEGER,
            ],
        );
    }

    public function updateDescription(int $id, string $description): void
    {
        $this->connection->executeStatement(
            'UPDATE merge_requests SET description = ? WHERE id = ?',
            [$description, $id],
            [ParameterType::STRING, ParameterType::INTEGER],
        );
    }

    public function updateBranches(int $id, null|string $targetBranch, null|string $sourceBranch): void
    {
        $this->connection->executeStatement(
            'UPDATE merge_requests
             SET target_branch = COALESCE(?, target_branch),
                 source_branch = COALESCE(?, source_branch)
             WHERE id = ?',
            [$targetBranch, $sourceBranch, $id],
            [ParameterType::STRING, ParameterType::STRING, ParameterType::INTEGER],
        );
    }

    public function findById(int $id): null|array
    {
        $row = DbRows::first($this->connection, 'SELECT * FROM merge_requests WHERE id = ?', [$id]);
        if ($row === null) {
            return null;
        }

        foreach (self::TIMESTAMP_COLUMNS as $column) {
            $value = $row[$column] ?? null;
            $row[$column] = $value === null ? null : PortableTimestamp::fromStorage((string) $value);
        }

        return $row;
    }

    public function isCached(int $id): bool
    {
        return DbRows::value($this->connection, 'SELECT 1 FROM merge_requests WHERE id = ?', [$id]) !== null;
    }

    public function allIds(): array
    {
        $ids = [];
        foreach (DbRows::list($this->connection, 'SELECT id FROM merge_requests') as $row) {
            $ids[] = (int) $row['id'];
        }

        return $ids;
    }

    public function openRefsCreatedAfter(int $after): array
    {
        $refs = [];
        foreach (
            DbRows::list(
                $this->connection,
                'SELECT id, project_id, iid, author_id FROM merge_requests
             WHERE state = \'opened\' AND created_at > ?',
                [PortableTimestamp::toStorage($after)],
            ) as $row
        ) {
            $refs[] = [
                'id' => (int) $row['id'],
                'project_id' => (int) $row['project_id'],
                'iid' => (int) $row['iid'],
                'author_id' => (int) $row['author_id'],
            ];
        }

        return $refs;
    }

    public function retentionIdsBefore(int $cutoff): array
    {
        $ids = [];
        foreach (
            DbRows::list(
                $this->connection,
                "SELECT id FROM merge_requests
             WHERE state IN ('merged', 'closed') AND COALESCE(merged_at, closed_at) < ?",
                [PortableTimestamp::toStorage($cutoff)],
            ) as $row
        ) {
            $ids[] = (int) $row['id'];
        }

        return $ids;
    }

    public function remove(int $id): void
    {
        $this->connection->executeStatement('DELETE FROM merge_requests WHERE id = ?', [$id]);
    }

    /**
     * @param array<string, int|float|string|null> $mr
     */
    private function nullableTimestamp(array $mr, string $key): null|string
    {
        $value = $mr[$key] ?? null;

        return $value === null ? null : PortableTimestamp::toStorage((int) $value);
    }
}
