<?php

declare(strict_types=1);

namespace App\Review\Infrastructure\Persistence;

use App\Shared\Infrastructure\Persistence\PortableTimestamp;
use Doctrine\DBAL\Connection;

use function array_key_exists;
use function in_array;
use function is_array;
use function is_numeric;
use function is_string;
use function json_decode;
use function json_encode;
use function max;
use function preg_match;
use function str_starts_with;
use function strtolower;
use function time;

/**
 * Portable DBAL persistence for per-user, per-MR continuous review checkpoints
 * (`review_checkpoints` table) with selective invalidation when new commits
 * modify previously seen files.
 */
final class ReviewCheckpointStore
{
    public function __construct(private readonly Connection $connection)
    {
    }

    /**
     * Selectively unchecks files whose blob SHA changed or that appear in
     * `$changedPaths`, while keeping untouched files marked Seen.
     *
     * @param array<string, string> $seenFiles        Map of `filePath => blobShaOrCommitSha`
     * @param array<string, string> $currentFileBlobs Map of `filePath => currentBlobSha`
     * @param list<string>          $changedPaths     Optional explicit list of paths changed since saved head SHA
     *
     * @return array{seen_files: array<string, string>, invalidated_files: list<string>}
     */
    public static function applySelectiveInvalidation(
        array $seenFiles,
        array $currentFileBlobs = [],
        array $changedPaths = [],
    ): array {
        $kept = [];
        $invalidated = [];

        foreach ($seenFiles as $path => $savedSig) {
            if (in_array($path, $changedPaths, true)) {
                $invalidated[] = $path;
                continue;
            }

            if (
                array_key_exists($path, $currentFileBlobs)
                && $currentFileBlobs[$path] !== ''
                && $savedSig !== ''
                && !self::blobShasMatch($savedSig, $currentFileBlobs[$path])
            ) {
                $invalidated[] = $path;
                continue;
            }

            $kept[$path] = $savedSig;
        }

        return [
            'seen_files' => $kept,
            'invalidated_files' => $invalidated,
        ];
    }

    /**
     * Compares two blob signatures while treating abbreviated (7-39 hex chars)
     * and full 40-char Git blob SHAs for the same object as equal.
     */
    private static function blobShasMatch(string $savedSig, string $currentBlob): bool
    {
        if ($savedSig === $currentBlob) {
            return true;
        }

        $a = strtolower($savedSig);
        $b = strtolower($currentBlob);
        if (
            preg_match('/^[0-9a-f]{7,40}$/', $a) === 1
            && preg_match('/^[0-9a-f]{7,40}$/', $b) === 1
        ) {
            return str_starts_with($a, $b) || str_starts_with($b, $a);
        }

        return false;
    }

    /**
     * @return null|array{
     *   gitlab_user_id: int,
     *   merge_request_id: int,
     *   head_sha: null|string,
     *   last_commit_sha: null|string,
     *   last_file_path: null|string,
     *   scroll_offset: int,
     *   seen_files: array<string, string>,
     *   updated_at: int
     * }
     */
    public function find(int $gitlabUserId, int $mergeRequestId): null|array
    {
        $row = $this->connection->fetchAssociative(
            'SELECT gitlab_user_id, merge_request_id, head_sha, last_commit_sha,
                    last_file_path, scroll_offset, seen_files_json, updated_at
             FROM review_checkpoints
             WHERE gitlab_user_id = ? AND merge_request_id = ?',
            [$gitlabUserId, $mergeRequestId],
        );
        if ($row === false) {
            return null;
        }

        return [
            'gitlab_user_id' => is_numeric($row['gitlab_user_id'] ?? null)
                ? (int) $row['gitlab_user_id']
                : $gitlabUserId,
            'merge_request_id' => is_numeric($row['merge_request_id'] ?? null)
                ? (int) $row['merge_request_id']
                : $mergeRequestId,
            'head_sha' => is_string($row['head_sha'] ?? null) ? $row['head_sha'] : null,
            'last_commit_sha' => is_string($row['last_commit_sha'] ?? null) ? $row['last_commit_sha'] : null,
            'last_file_path' => is_string($row['last_file_path'] ?? null) ? $row['last_file_path'] : null,
            'scroll_offset' => is_numeric($row['scroll_offset'] ?? null) ? max(0, (int) $row['scroll_offset']) : 0,
            'seen_files' => $this->decodeSeenFiles($row['seen_files_json'] ?? null),
            'updated_at' => PortableTimestamp::fromStorage($row['updated_at'] ?? null) ?? 0,
        ];
    }

    /**
     * @param array{
     *   head_sha?: null|string,
     *   last_commit_sha?: null|string,
     *   last_file_path?: null|string,
     *   scroll_offset?: int,
     *   seen_files?: array<string, string>
     * } $data
     *
     * @return array{
     *   gitlab_user_id: int,
     *   merge_request_id: int,
     *   head_sha: null|string,
     *   last_commit_sha: null|string,
     *   last_file_path: null|string,
     *   scroll_offset: int,
     *   seen_files: array<string, string>,
     *   updated_at: int
     * }
     */
    public function save(int $gitlabUserId, int $mergeRequestId, array $data, null|int $now = null): array
    {
        $clock = $now ?? time();
        $existing = $this->find($gitlabUserId, $mergeRequestId);

        $headSha = array_key_exists('head_sha', $data) ? $data['head_sha'] : ($existing['head_sha'] ?? null);
        $lastCommitSha = array_key_exists('last_commit_sha', $data)
            ? $data['last_commit_sha']
            : ($existing['last_commit_sha'] ?? null);
        $lastFilePath = array_key_exists('last_file_path', $data)
            ? $data['last_file_path']
            : ($existing['last_file_path'] ?? null);
        $scrollOffset = array_key_exists('scroll_offset', $data)
            ? max(0, $data['scroll_offset'])
            : ($existing['scroll_offset'] ?? 0);
        $seenFiles = array_key_exists('seen_files', $data)
            ? $data['seen_files']
            : ($existing['seen_files'] ?? []);

        $encoded = json_encode($seenFiles);
        $seenJson = $encoded === false ? '{}' : $encoded;

        $this->connection->executeStatement(
            'INSERT INTO review_checkpoints (
                gitlab_user_id, merge_request_id, head_sha, last_commit_sha,
                last_file_path, scroll_offset, seen_files_json, updated_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(gitlab_user_id, merge_request_id) DO UPDATE SET
                head_sha = excluded.head_sha,
                last_commit_sha = excluded.last_commit_sha,
                last_file_path = excluded.last_file_path,
                scroll_offset = excluded.scroll_offset,
                seen_files_json = excluded.seen_files_json,
                updated_at = excluded.updated_at',
            [
                $gitlabUserId,
                $mergeRequestId,
                $headSha,
                $lastCommitSha,
                $lastFilePath,
                $scrollOffset,
                $seenJson,
                PortableTimestamp::toStorage($clock),
            ],
        );

        return [
            'gitlab_user_id' => $gitlabUserId,
            'merge_request_id' => $mergeRequestId,
            'head_sha' => $headSha,
            'last_commit_sha' => $lastCommitSha,
            'last_file_path' => $lastFilePath,
            'scroll_offset' => $scrollOffset,
            'seen_files' => $seenFiles,
            'updated_at' => $clock,
        ];
    }

    /**
     * @return array<string, string>
     */
    private function decodeSeenFiles(mixed $raw): array
    {
        if (!is_string($raw) || $raw === '') {
            return [];
        }
        $decoded = json_decode($raw, true);
        if (!is_array($decoded)) {
            return [];
        }

        $out = [];
        foreach ($decoded as $path => $sig) {
            if (is_string($path) && $path !== '' && is_string($sig)) {
                $out[$path] = $sig;
            }
        }

        return $out;
    }
}
