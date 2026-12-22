<?php

declare(strict_types=1);

namespace App\ReadModel;

use App\Config\AppConfig;
use App\Config\RuntimeConfig;
use App\Metrics\JiraTicket;
use App\Metrics\MetricCalculator;
use App\Metrics\PipelineIndicator;
use App\Shared\Infrastructure\Persistence\SyncStateStore;

use function array_key_exists;
use function count;
use function gmdate;
use function is_array;
use function is_string;
use function json_decode;
use function rtrim;
use function sprintf;
use function usort;

use const DATE_ATOM;

/**
 * Builds the `/api/data` payload from the cache. Every per-MR and per-person
 * value is computed here; the frontend only renders.
 */
final class ApiBuilder
{
    /** User ranking refresh cadence (matches the daily `app:rank-users` cron). */
    private const RANK_INTERVAL_SECONDS = 86400;

    public function __construct(
        private readonly DatasetRepository $dataset,
        private readonly MetricCalculator $calculator,
        private readonly AppConfig $config,
        private readonly SyncStateStore $syncState,
        private readonly null|RuntimeConfig $runtimeConfig = null,
    ) {
    }

    /**
     * @param null|int $user Optional "my view" filter for the MR list.
     *
     * @return array<string, mixed>
     */
    public function build(string $granularity, int $now, null|int $user = null): array
    {
        $dataset = $this->dataset->load();

        $metrics = [];
        foreach ($this->calculator->all($dataset, $granularity, $now) as $name => $result) {
            $metrics[$name] = $result->toApiArray();
        }

        return [
            'meta' => $this->buildMeta($now),
            'users' => $this->buildUsers($dataset),
            'mrs' => $this->buildMrs($dataset, $now, $user),
            'metrics' => $metrics,
        ];
    }

    /**
     * Payload for a single open MR (same shape as one element of `mrs` in the
     * full payload), or null when the MR is not cached, not open, or hidden by
     * the "my view" filter. Serves `/api/mr/{id}` so an SSE-driven row patch
     * does not have to fetch and rebuild the whole dataset payload; the filter
     * must match `buildMrs()` so a row the user approved does not get spliced
     * back into "awaiting my review" by a `changed` event.
     *
     * @return array<string, mixed>|null
     */
    public function buildMr(int $id, int $now, null|int $user = null): null|array
    {
        $dataset = $this->dataset->load();
        $approvedByUser = $user === null ? [] : $this->approverMrIdsByUser($dataset, $user);

        foreach ($dataset->mrs as $mr) {
            if (
                (int) $mr['id'] === $id
                && (string) $mr['state'] === 'opened'
                && $this->visibleToUser($mr, $user, $approvedByUser)
            ) {
                return $this->buildMrRow($mr, $this->dataset->projectInfos(), $dataset, $now);
            }
        }

        return null;
    }

    /**
     * @return array<string, int|string|null>
     */
    private function buildMeta(int $now): array
    {
        $lastSyncRaw = $this->syncState->get('last_sync');
        $lastSync = $lastSyncRaw === null ? null : (int) $lastSyncRaw;
        $cacheAge = $lastSync === null ? null : $now - $lastSync;
        $lastRankRaw = $this->syncState->get('last_rank_at');
        $lastRank = $lastRankRaw === null ? null : (int) $lastRankRaw;

        return [
            'required_approvals' => $this->requiredApprovals(),
            'stale_days' => AppConfig::STALE_DAYS,
            'window_days' => AppConfig::WINDOW_DAYS,
            'coverage_window_days' => AppConfig::COVERAGE_WINDOW_DAYS,
            'jira_url' => $this->jiraUrl(),
            'generated_at' => $this->iso($now),
            'cache_age_seconds' => $cacheAge,
            'last_sync_at' => $lastSync === null ? null : $this->iso($lastSync),
            'last_rank_at' => $lastRank === null ? null : $this->iso($lastRank),
            'next_rank_at' => $lastRank === null ? null : $this->iso($lastRank + self::RANK_INTERVAL_SECONDS),
        ];
    }

    /**
     * @return list<array{id: int, name: string, username: string, avatar_url: string|null, mr_count: int}>
     */
    private function buildUsers(Dataset $dataset): array
    {
        $users = [];
        foreach ($dataset->users as $user) {
            $users[] = [
                'id' => (int) $user['id'],
                'name' => (string) $user['name'],
                'username' => (string) $user['username'],
                'avatar_url' => $user['avatar_url'] === null ? null : (string) $user['avatar_url'],
                'mr_count' => (int) ($user['mr_count'] ?? 0),
            ];
        }

        return $users;
    }

    /**
     * The rows the MR list renders: open MRs only. Merged and closed MRs are
     * kept in the cache for the merge/review metrics but are not shown in the
     * list. Stale open MRs are flagged `stale`.
     *
     * @return list<array<string, mixed>>
     */
    private function buildMrs(Dataset $dataset, int $now, null|int $user): array
    {
        $projects = $this->dataset->projectInfos();
        $approvedByUser = $user === null ? [] : $this->approverMrIdsByUser($dataset, $user);

        $rows = [];
        foreach ($dataset->mrs as $mr) {
            if ((string) $mr['state'] !== 'opened') {
                continue;
            }
            if (!$this->visibleToUser($mr, $user, $approvedByUser)) {
                continue;
            }
            $rows[] = $this->buildMrRow($mr, $projects, $dataset, $now);
        }

        return $rows;
    }

    /**
     * The "my view" list filter: keep MRs I authored, and MRs I have not
     * reviewed yet (not mine and not yet approved by me). Drop MRs I already
     * approved — they are not waiting on my review. Shared by the full list
     * and the single-MR row patch so the two can never disagree.
     *
     * @param array<string, int|float|string|null> $mr
     * @param array<int, true> $approvedByUser
     */
    private function visibleToUser(array $mr, null|int $user, array $approvedByUser): bool
    {
        if ($user === null) {
            return true;
        }

        return (int) $mr['author_id'] === $user || !array_key_exists((int) $mr['id'], $approvedByUser);
    }

    /**
     * @return array<int, true> MR ids the given user has approved.
     */
    private function approverMrIdsByUser(Dataset $dataset, int $user): array
    {
        $ids = [];
        foreach ($dataset->approvals as $approval) {
            if ((int) $approval['user_id'] === $user) {
                $ids[(int) $approval['merge_request_id']] = true;
            }
        }

        return $ids;
    }

    /**
     * @param array<string, int|float|string|null> $mr
     * @param array<int, array{id: int, path_with_namespace: string, name: string, avatar_url: string|null}> $projects
     *
     * @return array{
     *   id: int,
     *   iid: int,
     *   project: array{id: int, path_with_namespace: string, name: string, avatar_url: string|null},
     *   title: string,
     *   jira_ticket: string|null,
     *   description: string,
     *   author: array{id: int, name: string, username: string, avatar_url: string|null},
     *   state: string,
     *   draft: bool,
     *   stale: bool,
     *   created_at: string,
     *   merged_at: string|null,
     *   closed_at: string|null,
     *   web_url: string,
     *   age_seconds: int,
     *   time_to_first_approval_seconds: int|null,
     *   commit_count: int,
     *   commit_diff_urls: list<string>,
     *   additions: int|null,
     *   deletions: int|null,
     *   pipeline: array{status: string, indicator: string, tint: string|null},
     *   approvers: list<array{
     *     id: int, name: string, username: string, avatar_url: string|null, approved_at: string|null
     *   }>,
     *   needs_rebase: bool,
     *   unresolved_discussions: int,
     *   approved: bool,
     *   ready: bool
     * }
     */
    private function buildMrRow(array $mr, array $projects, Dataset $dataset, int $now): array
    {
        $id = (int) $mr['id'];
        $state = (string) $mr['state'];
        $createdAt = (int) $mr['created_at'];
        $mergedAt = $mr['merged_at'] === null ? null : (int) $mr['merged_at'];
        $closedAt = $mr['closed_at'] === null ? null : (int) $mr['closed_at'];
        $project = $this->projectFor($projects, (int) $mr['project_id']);
        $projectPath = $project['path_with_namespace'];
        $iid = (int) $mr['iid'];

        $ageSeconds = match ($state) {
            'merged' => ($mergedAt ?? $now) - $createdAt,
            'closed' => ($closedAt ?? $now) - $createdAt,
            default => $now - $createdAt,
        };

        $commitShas = $this->currentCommitShas($dataset, $id);
        $commitDiffUrls = [];
        foreach ($commitShas as $sha) {
            $commitDiffUrls[] = sprintf(
                '%s/%s/-/merge_requests/%d/diffs?commit_id=%s',
                rtrim($this->gitlabUrl(), '/'),
                $projectPath,
                $iid,
                $sha,
            );
        }

        // Per-MR line changes shown in the row: sum the cached commit stats
        // over the current commit set (the same set `mr_size` averages per
        // author). Null when no current commit has stats yet — stats are
        // fetched once per sha on sync, so a freshly-seeded MR may lack them.
        $commitStats = $this->currentCommitStats($dataset, $id);

        $pipeline = $this->pipelineFor($dataset, $id);
        $approvers = $this->approversFor($dataset, $id);
        $unresolvedDiscussions = $this->unresolvedDiscussionCount($dataset, $id);
        $approved = count($approvers) >= $this->requiredApprovals();
        $ready = $approved && $pipeline['indicator'] === 'check' && $unresolvedDiscussions === 0;
        $mergeStatus = (string) ($mr['merge_status'] ?? '');
        $needsRebase = (int) ($mr['has_conflicts'] ?? 0) === 1
            || $mergeStatus === 'cannot_be_merged'
            || $mergeStatus === 'cannot_be_merged_recheck';

        return [
            'id' => $id,
            'iid' => $iid,
            'project' => $project,
            'title' => (string) $mr['title'],
            'jira_ticket' => JiraTicket::extract((string) $mr['title']),
            'description' => $mr['description'] === null ? '' : (string) $mr['description'],
            'author' => $this->findUser($dataset, (int) $mr['author_id']),
            'state' => $state,
            'draft' => (int) $mr['draft'] === 1,
            'stale' => $state === 'opened' && ($now - $createdAt) > (AppConfig::STALE_DAYS * 86400),
            'created_at' => $this->iso($createdAt),
            'merged_at' => $mergedAt === null ? null : $this->iso($mergedAt),
            'closed_at' => $closedAt === null ? null : $this->iso($closedAt),
            'web_url' => $mr['web_url'] === null ? '' : (string) $mr['web_url'],
            'age_seconds' => $ageSeconds,
            'time_to_first_approval_seconds' => $this->firstApprovalSeconds($dataset, $id, $createdAt),
            'commit_count' => count($commitShas),
            'commit_diff_urls' => $commitDiffUrls,
            'additions' => $commitStats['additions'],
            'deletions' => $commitStats['deletions'],
            'pipeline' => $pipeline,
            'approvers' => $approvers,
            'needs_rebase' => $needsRebase,
            'unresolved_discussions' => $unresolvedDiscussions,
            'approved' => $approved,
            'ready' => $ready,
            'labels' => $this->labelsFor($mr),
        ];
    }

    /**
     * MR label names from the stored JSON column. Feeds the label badges.
     *
     * @param array<string, int|float|string|null> $mr
     *
     * @return list<string>
     */
    private function labelsFor(array $mr): array
    {
        $raw = $mr['labels'] ?? '';
        if (!is_string($raw) || $raw === '') {
            return [];
        }

        $decoded = json_decode($raw, true);
        if (!is_array($decoded)) {
            return [];
        }

        $labels = [];
        foreach ($decoded as $label) {
            if (is_string($label)) {
                $labels[] = $label;
            }
        }

        return $labels;
    }

    /**
     * @return array{id: int, name: string, username: string, avatar_url: string|null}
     */
    private function findUser(Dataset $dataset, int $id): array
    {
        foreach ($dataset->users as $user) {
            if ((int) $user['id'] === $id) {
                return [
                    'id' => $id,
                    'name' => (string) $user['name'],
                    'username' => (string) $user['username'],
                    'avatar_url' => $user['avatar_url'] === null ? null : (string) $user['avatar_url'],
                ];
            }
        }

        return ['id' => $id, 'name' => 'Unknown', 'username' => '', 'avatar_url' => null];
    }

    private function firstApprovalSeconds(Dataset $dataset, int $mrId, int $createdAt): null|int
    {
        $first = null;
        foreach ($dataset->approvals as $approval) {
            if ((int) $approval['merge_request_id'] !== $mrId) {
                continue;
            }
            $at = (int) $approval['created_at'];
            if ($first === null || $at < $first) {
                $first = $at;
            }
        }

        return $first === null ? null : $first - $createdAt;
    }

    /**
     * Discussion threads of an MR that have at least one unresolved resolvable
     * note. Feeds the "unresolved discussion" status badge.
     */
    private function unresolvedDiscussionCount(Dataset $dataset, int $mrId): int
    {
        $count = 0;
        foreach ($dataset->discussions as $discussion) {
            if ((int) $discussion['merge_request_id'] !== $mrId) {
                continue;
            }
            if ((int) ($discussion['resolved'] ?? 1) === 0) {
                $count++;
            }
        }

        return $count;
    }

    /**
     * Approvers of an MR, earliest approval first, with their avatar. Serves the
     * first-approver avatar, the approvers column, and the "ready" state.
     *
     * @return list<array{id: int, name: string, username: string, avatar_url: string|null, approved_at: string|null}>
     */
    private function approversFor(Dataset $dataset, int $mrId): array
    {
        $approvals = [];
        foreach ($dataset->approvals as $approval) {
            if ((int) $approval['merge_request_id'] !== $mrId) {
                continue;
            }
            $approvals[] = [
                'user_id' => (int) $approval['user_id'],
                'created_at' => (int) $approval['created_at'],
            ];
        }

        usort($approvals, static fn (array $a, array $b): int => $a['created_at'] <=> $b['created_at']);

        $approvers = [];
        foreach ($approvals as $approval) {
            $user = $this->findUser($dataset, $approval['user_id']);
            $approvers[] = [
                'id' => $user['id'],
                'name' => $user['name'],
                'username' => $user['username'],
                'avatar_url' => $user['avatar_url'],
                'approved_at' => $this->iso($approval['created_at']),
            ];
        }

        return $approvers;
    }

    /**
     * @return array{status: string, indicator: string, tint: string|null}
     */
    private function pipelineFor(Dataset $dataset, int $mrId): array
    {
        $pipelines = [];
        foreach ($dataset->pipelines as $pipeline) {
            if ((int) $pipeline['merge_request_id'] !== $mrId) {
                continue;
            }
            $pipelines[] = [
                'id' => (int) $pipeline['id'],
                'status' => (string) $pipeline['status'],
            ];
        }

        $jobs = [];
        foreach ($dataset->jobs as $job) {
            if ((int) $job['merge_request_id'] !== $mrId) {
                continue;
            }
            $jobs[] = [
                'pipeline_id' => (int) $job['pipeline_id'],
                'status' => (string) $job['status'],
            ];
        }

        return PipelineIndicator::compute($pipelines, $jobs);
    }

    /**
     * @return list<string>
     */
    private function currentCommitShas(Dataset $dataset, int $mrId): array
    {
        $shas = [];
        foreach ($dataset->commits as $commit) {
            if ((int) $commit['merge_request_id'] !== $mrId) {
                continue;
            }
            if ((int) $commit['current'] !== 1) {
                continue;
            }
            $shas[] = (string) $commit['sha'];
        }

        return $shas;
    }

    /**
     * Sum of cached additions/deletions over the MR's current commits. Both
     * are null when no current commit carries stats yet.
     *
     * @return array{additions: int|null, deletions: int|null}
     */
    private function currentCommitStats(Dataset $dataset, int $mrId): array
    {
        $additions = 0;
        $deletions = 0;
        $hasStats = false;
        foreach ($dataset->commits as $commit) {
            if ((int) $commit['merge_request_id'] !== $mrId) {
                continue;
            }
            if ((int) $commit['current'] !== 1) {
                continue;
            }
            if ($commit['additions'] !== null || $commit['deletions'] !== null) {
                $hasStats = true;
            }
            $additions += (int) ($commit['additions'] ?? 0);
            $deletions += (int) ($commit['deletions'] ?? 0);
        }

        return $hasStats
            ? ['additions' => $additions, 'deletions' => $deletions]
            : ['additions' => null, 'deletions' => null];
    }

    /**
     * @param array<int, array{id: int, path_with_namespace: string, name: string, avatar_url: string|null}> $projects
     *
     * @return array{id: int, path_with_namespace: string, name: string, avatar_url: string|null}
     */
    private function projectFor(array $projects, int $id): array
    {
        return $projects[$id] ?? [
            'id' => $id,
            'path_with_namespace' => '',
            'name' => '',
            'avatar_url' => null,
        ];
    }

    private function iso(int $epoch): string
    {
        return gmdate(DATE_ATOM, $epoch);
    }

    private function gitlabUrl(): string
    {
        return $this->runtimeConfig !== null ? $this->runtimeConfig->gitlabUrl() : $this->config->gitlabUrl;
    }

    private function requiredApprovals(): int
    {
        return $this->runtimeConfig !== null
            ? $this->runtimeConfig->requiredApprovals()
            : $this->config->requiredApprovals;
    }

    private function jiraUrl(): string
    {
        return $this->runtimeConfig !== null ? $this->runtimeConfig->jiraUrl() : $this->config->jiraUrl;
    }
}
