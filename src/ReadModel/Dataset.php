<?php

declare(strict_types=1);

namespace App\ReadModel;

use function array_key_exists;
use function explode;
use function is_string;
use function strtolower;
use function trim;

/**
 * In-memory snapshot of the cache, fed into the pure metric functions and the
 * API builder. Rows are the canonical read-model shape: Doctrine-native column
 * names (`merge_request_id`, ...) with timestamps decoded back to epoch
 * seconds, as returned by {@see DatasetRepository::load()}.
 */
final class Dataset
{
    /**
     * @param list<array<string, int|float|string|null>> $users
     * @param list<array<string, int|float|string|null>> $mrs
     * @param list<array<string, int|float|string|null>> $approvals
     * @param list<array<string, int|float|string|null>> $discussions
     * @param list<array<string, int|float|string|null>> $commits
     * @param list<array<string, int|float|string|null>> $pipelines
     * @param list<array<string, int|float|string|null>> $jobs
     */
    public function __construct(
        public readonly array $users,
        public readonly array $mrs,
        public readonly array $approvals,
        public readonly array $discussions,
        public readonly array $commits,
        public readonly array $pipelines,
        public readonly array $jobs,
    ) {
    }

    /**
     * Parses a comma-separated `exclude_users` query parameter into normalized
     * non-empty tokens (numeric user IDs and/or usernames).
     *
     * @return list<string>
     */
    public static function parseExcludeUsersParam(mixed $raw): array
    {
        if (!is_string($raw) || trim($raw) === '') {
            return [];
        }

        $result = [];
        $seen = [];
        foreach (explode(',', $raw) as $part) {
            $token = trim($part);
            if ($token === '') {
                continue;
            }
            $key = strtolower($token);
            if (array_key_exists($key, $seen)) {
                continue;
            }
            $seen[$key] = true;
            $result[] = $token;
        }

        return $result;
    }

    /**
     * Returns a copy of this dataset excluding any users matched by numeric ID
     * or case-insensitive username, along with their authored MRs and their
     * approval/discussion activity so graphs and leaderboards omit them cleanly.
     *
     * @param list<string> $excludeIdentifiers
     */
    public function excludingUsers(array $excludeIdentifiers): self
    {
        if ($excludeIdentifiers === []) {
            return $this;
        }

        $excludeTokens = [];
        $excludedIds = [];
        foreach ($excludeIdentifiers as $raw) {
            $token = trim($raw);
            if ($token === '') {
                continue;
            }
            $lower = strtolower($token);
            $excludeTokens[$lower] = true;
            if ((string) (int) $token === $token && (int) $token > 0) {
                $excludedIds[(int) $token] = true;
            }
        }

        if ($excludeTokens === [] && $excludedIds === []) {
            return $this;
        }

        $keptUsers = [];
        foreach ($this->users as $user) {
            $id = (int) $user['id'];
            $username = strtolower(trim((string) ($user['username'] ?? '')));
            if (
                array_key_exists($id, $excludedIds)
                || ($username !== '' && array_key_exists($username, $excludeTokens))
            ) {
                $excludedIds[$id] = true;
                continue;
            }
            $keptUsers[] = $user;
        }

        if ($excludedIds === []) {
            return $this;
        }

        $keptMrs = [];
        $keptMrIds = [];
        foreach ($this->mrs as $mr) {
            $authorId = (int) ($mr['author_id'] ?? 0);
            if (array_key_exists($authorId, $excludedIds)) {
                continue;
            }
            $keptMrs[] = $mr;
            $keptMrIds[(int) $mr['id']] = true;
        }

        $keptApprovals = [];
        foreach ($this->approvals as $approval) {
            $mrId = (int) ($approval['merge_request_id'] ?? 0);
            $userId = (int) ($approval['user_id'] ?? 0);
            if (!array_key_exists($mrId, $keptMrIds) || array_key_exists($userId, $excludedIds)) {
                continue;
            }
            $keptApprovals[] = $approval;
        }

        $keptDiscussions = [];
        foreach ($this->discussions as $discussion) {
            $mrId = (int) ($discussion['merge_request_id'] ?? 0);
            $userId = (int) ($discussion['user_id'] ?? $discussion['author_id'] ?? 0);
            if (!array_key_exists($mrId, $keptMrIds) || array_key_exists($userId, $excludedIds)) {
                continue;
            }
            $keptDiscussions[] = $discussion;
        }

        $keptCommits = [];
        foreach ($this->commits as $commit) {
            if (array_key_exists((int) ($commit['merge_request_id'] ?? 0), $keptMrIds)) {
                $keptCommits[] = $commit;
            }
        }

        $keptPipelines = [];
        foreach ($this->pipelines as $pipeline) {
            if (array_key_exists((int) ($pipeline['merge_request_id'] ?? 0), $keptMrIds)) {
                $keptPipelines[] = $pipeline;
            }
        }

        $keptJobs = [];
        foreach ($this->jobs as $job) {
            if (array_key_exists((int) ($job['merge_request_id'] ?? 0), $keptMrIds)) {
                $keptJobs[] = $job;
            }
        }

        return new self(
            $keptUsers,
            $keptMrs,
            $keptApprovals,
            $keptDiscussions,
            $keptCommits,
            $keptPipelines,
            $keptJobs,
        );
    }
}
