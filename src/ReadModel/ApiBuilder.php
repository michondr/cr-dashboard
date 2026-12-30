<?php

declare(strict_types=1);

namespace App\ReadModel;

use App\Config\AppConfig;
use App\Config\RuntimeConfig;
use App\Metrics\JiraTicket;
use App\Metrics\MetricCalculator;
use App\Metrics\PipelineIndicator;
use App\Review\Infrastructure\Persistence\StandupClearStore;
use App\Review\Infrastructure\Persistence\UserReviewStateStore;
use App\Shared\Infrastructure\Persistence\SyncStateStore;
use Doctrine\DBAL\Connection;

use function array_key_exists;
use function array_slice;
use function count;
use function gmdate;
use function is_array;
use function is_int;
use function is_string;
use function json_decode;
use function rtrim;
use function sprintf;
use function strcmp;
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

    private readonly KanbanClassifier $kanbanClassifier;

    public function __construct(
        private readonly DatasetRepository $dataset,
        private readonly MetricCalculator $calculator,
        private readonly AppConfig $config,
        private readonly SyncStateStore $syncState,
        private readonly null|RuntimeConfig $runtimeConfig = null,
        private readonly null|UserReviewStateStore $reviewStates = null,
        private readonly null|StandupClearStore $standupClears = null,
        null|KanbanClassifier $kanbanClassifier = null,
        private readonly null|Connection $connection = null,
    ) {
        $this->kanbanClassifier = $kanbanClassifier ?? new KanbanClassifier();
    }

    /**
     * @param null|int $user Optional "my view" filter for the MR list.
     * @param list<string> $excludeUsers Optional hidden user IDs/usernames to exclude from MRs, stats & users.
     *
     * @return array<string, mixed>
     */
    public function build(
        string $granularity,
        int $now,
        null|int $user = null,
        array $excludeUsers = [],
        bool $includeStale = false,
    ): array {
        $fullDataset = $this->dataset->load();
        $dataset = $fullDataset->excludingUsers($excludeUsers);

        $metricResults = $this->connection !== null
            ? $this->calculator->allFromDatabase($this->connection, $granularity, $now, $excludeUsers)
            : $this->calculator->all($dataset, $granularity, $now);

        $metrics = [];
        foreach ($metricResults as $name => $result) {
            $metrics[$name] = $result->toApiArray();
        }

        $reviewStates = $user === null ? [] : ($this->reviewStates?->forUser($user) ?? []);
        $standupClear = $user === null ? null : $this->standupClears?->getForUser($user);
        $projects = $this->dataset->projectInfos();

        return [
            'meta' => $this->buildMeta($now),
            'users' => $this->buildUsers($dataset),
            'all_users' => $this->buildUsers($fullDataset),
            'mrs' => $this->buildMrs(
                $dataset,
                $projects,
                $now,
                $user,
                $reviewStates,
                $standupClear,
                $includeStale,
                $fullDataset->mrs,
            ),
            'kanban' => $user === null
                ? null
                : $this->buildKanbanFromDataset(
                    $dataset,
                    $projects,
                    $now,
                    $user,
                    $reviewStates,
                    $standupClear,
                    $includeStale,
                    $fullDataset->mrs,
                ),
            'metrics' => $metrics,
        ];
    }

    /**
     * Returns all known synced users (unfiltered), for Settings -> Users & Filters.
     *
     * @return list<array{id: int, name: string, username: string, avatar_url: string|null, mr_count: int}>
     */
    public function buildAllUsers(): array
    {
        return $this->buildUsers($this->dataset->load());
    }

    /**
     * Dedicated 4-column Kanban payload for `$userId` (also embedded under
     * `kanban` in `/api/data?user=<id>`).
     *
     * @param list<string> $excludeUsers
     *
     * @return array{
     *   user_id: int,
     *   rejected: list<array<string, mixed>>,
     *   needs_review: list<array<string, mixed>>,
     *   approved_standup: list<array<string, mixed>>,
     *   merged: list<array<string, mixed>>,
     *   authored: list<array<string, mixed>>,
     *   standup_cleared_at: null|string,
     *   merged_cleared_at: null|string,
     *   stale_needs_review_count: int
     * }
     */
    public function buildKanban(
        int $userId,
        int $now,
        array $excludeUsers = [],
        bool $includeStale = false,
    ): array {
        $fullDataset = $this->dataset->load();
        $dataset = $fullDataset->excludingUsers($excludeUsers);
        $projects = $this->dataset->projectInfos();
        $reviewStates = $this->reviewStates?->forUser($userId) ?? [];
        $standupClear = $this->standupClears?->getForUser($userId);

        return $this->buildKanbanFromDataset(
            $dataset,
            $projects,
            $now,
            $userId,
            $reviewStates,
            $standupClear,
            $includeStale,
            $fullDataset->mrs,
        );
    }

    /**
     * Payload for a single open MR (same shape as one element of `mrs` in the
     * full payload), or null when the MR is not cached, not open, or hidden by
     * the "my view" / hidden-users / stale filters.
     *
     * @param list<string> $excludeUsers
     *
     * @return array<string, mixed>|null
     */
    public function buildMr(
        int $id,
        int $now,
        null|int $user = null,
        array $excludeUsers = [],
        bool $includeStale = false,
    ): null|array {
        $fullDataset = $this->dataset->load();
        $dataset = $fullDataset->excludingUsers($excludeUsers);
        $approvedByUser = $user === null ? [] : $this->approverMrIdsByUser($dataset, $user);
        $reviewStates = $user === null ? [] : ($this->reviewStates?->forUser($user) ?? []);
        $standupClear = $user === null ? null : $this->standupClears?->getForUser($user);

        foreach ($dataset->mrs as $mr) {
            if (
                (int) $mr['id'] === $id
                && (string) $mr['state'] === 'opened'
                && $this->visibleToUser($mr, $user, $approvedByUser, $now, $includeStale)
            ) {
                $classification = $user === null
                    ? null
                    : $this->kanbanClassifier->classify(
                        $mr,
                        $dataset,
                        $user,
                        $reviewStates[$id] ?? null,
                        $standupClear,
                        $now,
                        $includeStale,
                    );

                return $this->buildMrRow(
                    $mr,
                    $this->dataset->projectInfos(),
                    $dataset,
                    $now,
                    $classification,
                    $fullDataset->mrs,
                );
            }
        }

        return null;
    }

    /**
     * Payload for a single MR looked up by its GitLab MR number (`iid`), used
     * for clean `?mr=<iid>` URL deep-links & page reloads (works for open,
     * merged, and closed MRs alike). Optional `$projectId` disambiguates when
     * multiple synced projects share the same `!iid`.
     *
     * @param list<string> $excludeUsers
     *
     * @return array<string, mixed>|null
     */
    public function buildMrByIid(
        int $iid,
        int $now,
        null|int $projectId = null,
        null|int $user = null,
        array $excludeUsers = [],
    ): null|array {
        $fullDataset = $this->dataset->load();
        $dataset = $fullDataset->excludingUsers($excludeUsers);
        $reviewStates = $user === null ? [] : ($this->reviewStates?->forUser($user) ?? []);
        $standupClear = $user === null ? null : $this->standupClears?->getForUser($user);

        /** @var null|array<string, int|float|string|null> $best */
        $best = null;
        foreach ($fullDataset->mrs as $mr) {
            if ((int) $mr['iid'] !== $iid) {
                continue;
            }
            if ($projectId !== null && (int) $mr['project_id'] !== $projectId) {
                continue;
            }
            if ($best === null) {
                $best = $mr;
                continue;
            }
            $mrOpen = (string) $mr['state'] === 'opened' ? 1 : 0;
            $bestOpen = (string) $best['state'] === 'opened' ? 1 : 0;
            if ($mrOpen !== $bestOpen) {
                if ($mrOpen > $bestOpen) {
                    $best = $mr;
                }
                continue;
            }
            $mrUpdated = (int) ($mr['updated_at'] ?? 0);
            $bestUpdated = (int) ($best['updated_at'] ?? 0);
            if ($mrUpdated !== $bestUpdated) {
                if ($mrUpdated > $bestUpdated) {
                    $best = $mr;
                }
                continue;
            }
            if ((int) $mr['id'] > (int) $best['id']) {
                $best = $mr;
            }
        }

        if ($best === null) {
            return null;
        }

        $mrId = (int) $best['id'];
        $classification = $user === null
            ? null
            : $this->kanbanClassifier->classify(
                $best,
                $dataset,
                $user,
                $reviewStates[$mrId] ?? null,
                $standupClear,
                $now,
                true,
            );

        return $this->buildMrRow(
            $best,
            $this->dataset->projectInfos(),
            $dataset,
            $now,
            $classification,
            $fullDataset->mrs,
        );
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
     * kept in the cache for the merge/review metrics (and Standup Approved in
     * Kanban) but are not shown in the open MR table.
     *
     * @param array<int, array{
     *   id: int,
     *   path_with_namespace: string,
     *   name: string,
     *   avatar_url: string|null,
     *   default_branch: string|null
     * }> $projects
     * @param array<int, array{
     *   merge_request_id: int,
     *   user_id: int,
     *   requested_changes_at: null|int,
     *   requested_changes_sha: null|string,
     *   discussion_at: null|int,
     *   discussion_sha: null|string,
     *   approved_at: null|int,
     *   updated_at: int
     * }> $reviewStates
     * @param null|array{
     *   user_id: int,
     *   cleared_at: null|int,
     *   cleared_mr_ids: list<int>,
     *   merged_cleared_at?: null|int,
     *   merged_cleared_mr_ids?: list<int>
     * } $standupClear
     * @param null|list<array<string, int|float|string|null>> $allMrs
     *
     * @return list<array<string, mixed>>
     */
    private function buildMrs(
        Dataset $dataset,
        array $projects,
        int $now,
        null|int $user,
        array $reviewStates,
        null|array $standupClear,
        bool $includeStale = false,
        null|array $allMrs = null,
    ): array {
        $approvedByUser = $user === null ? [] : $this->approverMrIdsByUser($dataset, $user);
        $mrPool = $allMrs ?? $dataset->mrs;

        $rows = [];
        foreach ($dataset->mrs as $mr) {
            if ((string) $mr['state'] !== 'opened') {
                continue;
            }
            if (!$this->visibleToUser($mr, $user, $approvedByUser, $now, $includeStale)) {
                continue;
            }
            $mrId = (int) $mr['id'];
            $classification = $user === null
                ? null
                : $this->kanbanClassifier->classify(
                    $mr,
                    $dataset,
                    $user,
                    $reviewStates[$mrId] ?? null,
                    $standupClear,
                    $now,
                    $includeStale,
                );
            $rows[] = $this->buildMrRow($mr, $projects, $dataset, $now, $classification, $mrPool);
        }

        return $rows;
    }

    /**
     * Builds the 4-column Kanban payload for `$userId`:
     * Rejected -> Needs my review (Returned pinned top; stale MRs excluded by
     * default unless `$includeStale` is true) -> Approved (open approved MRs
     * until cleared) -> Merged (all recently merged MRs regardless of approval,
     * flagging `approved_by_me` and `reviewed_by_me`, until cleared).
     *
     * @param array<int, array{
     *   id: int,
     *   path_with_namespace: string,
     *   name: string,
     *   avatar_url: string|null,
     *   default_branch: string|null
     * }> $projects
     * @param array<int, array{
     *   merge_request_id: int,
     *   user_id: int,
     *   requested_changes_at: null|int,
     *   requested_changes_sha: null|string,
     *   discussion_at: null|int,
     *   discussion_sha: null|string,
     *   approved_at: null|int,
     *   updated_at: int
     * }> $reviewStates
     * @param null|array{
     *   user_id: int,
     *   cleared_at: null|int,
     *   cleared_mr_ids: list<int>,
     *   merged_cleared_at?: null|int,
     *   merged_cleared_mr_ids?: list<int>
     * } $standupClear
     * @param null|list<array<string, int|float|string|null>> $allMrs
     *
     * @return array{
     *   user_id: int,
     *   rejected: list<array<string, mixed>>,
     *   needs_review: list<array<string, mixed>>,
     *   approved_standup: list<array<string, mixed>>,
     *   merged: list<array<string, mixed>>,
     *   authored: list<array<string, mixed>>,
     *   standup_cleared_at: null|string,
     *   merged_cleared_at: null|string,
     *   stale_needs_review_count: int
     * }
     */
    private function buildKanbanFromDataset(
        Dataset $dataset,
        array $projects,
        int $now,
        int $userId,
        array $reviewStates,
        null|array $standupClear,
        bool $includeStale = false,
        null|array $allMrs = null,
    ): array {
        $mrPool = $allMrs ?? $dataset->mrs;
        $rejected = [];
        $needsReturned = [];
        $needsUntouched = [];
        $approvedStandup = [];
        $merged = [];
        $authored = [];
        $staleNeedsReviewCount = 0;

        foreach ($dataset->mrs as $mr) {
            $mrId = (int) $mr['id'];
            $isStale = KanbanClassifier::isStale($mr, $now);
            $classification = $this->kanbanClassifier->classify(
                $mr,
                $dataset,
                $userId,
                $reviewStates[$mrId] ?? null,
                $standupClear,
                $now,
                $includeStale,
            );
            $bucket = $classification['bucket'];
            if (
                $bucket === null
                || $bucket === KanbanClassifier::BUCKET_APPROVED_CLEARED
                || $bucket === KanbanClassifier::BUCKET_MERGED_CLEARED
            ) {
                if ($isStale && !$includeStale) {
                    $withStale = $this->kanbanClassifier->classify(
                        $mr,
                        $dataset,
                        $userId,
                        $reviewStates[$mrId] ?? null,
                        $standupClear,
                        $now,
                        true,
                    );
                    if ($withStale['bucket'] === KanbanClassifier::BUCKET_NEEDS_REVIEW) {
                        $staleNeedsReviewCount++;
                    }
                }
                continue;
            }

            $row = $this->buildMrRow($mr, $projects, $dataset, $now, $classification, $mrPool);
            if ($bucket === KanbanClassifier::BUCKET_REJECTED) {
                $rejected[] = $row;
            } elseif ($bucket === KanbanClassifier::BUCKET_NEEDS_REVIEW) {
                if ($isStale) {
                    $staleNeedsReviewCount++;
                }
                if ($classification['returned_after_changes']) {
                    $needsReturned[] = $row;
                } else {
                    $needsUntouched[] = $row;
                }
            } elseif ($bucket === KanbanClassifier::BUCKET_APPROVED) {
                $approvedStandup[] = $row;
            } elseif ($bucket === KanbanClassifier::BUCKET_MERGED) {
                $merged[] = $row;
            } elseif ($bucket === KanbanClassifier::BUCKET_AUTHORED) {
                $authored[] = $row;
            }
        }

        $sortByCreatedAsc = static fn (array $a, array $b): int => strcmp(
            is_string($a['created_at'] ?? null) ? $a['created_at'] : '',
            is_string($b['created_at'] ?? null) ? $b['created_at'] : '',
        );
        usort($rejected, $sortByCreatedAsc);
        usort($needsReturned, $sortByCreatedAsc);
        usort($needsUntouched, $sortByCreatedAsc);
        usort($authored, $sortByCreatedAsc);
        usort($approvedStandup, static function (array $a, array $b): int {
            $bTime = is_string($b['created_at'] ?? null) ? $b['created_at'] : '';
            $aTime = is_string($a['created_at'] ?? null) ? $a['created_at'] : '';

            return strcmp($bTime, $aTime);
        });
        usort($merged, static function (array $a, array $b): int {
            $bTime = is_string($b['merged_at'] ?? null)
                ? $b['merged_at']
                : (is_string($b['created_at'] ?? null) ? $b['created_at'] : '');
            $aTime = is_string($a['merged_at'] ?? null)
                ? $a['merged_at']
                : (is_string($a['created_at'] ?? null) ? $a['created_at'] : '');
            $cmp = strcmp($bTime, $aTime);
            if ($cmp !== 0) {
                return $cmp;
            }

            $bId = is_int($b['id'] ?? null) ? $b['id'] : 0;
            $aId = is_int($a['id'] ?? null) ? $a['id'] : 0;

            return $bId <=> $aId;
        });
        $merged = array_slice($merged, 0, KanbanClassifier::MERGED_MAX_ITEMS);

        $clearedAt = $standupClear['cleared_at'] ?? null;
        $mergedClearedAt = $standupClear['merged_cleared_at'] ?? null;

        return [
            'user_id' => $userId,
            'rejected' => $rejected,
            'needs_review' => [...$needsReturned, ...$needsUntouched],
            'approved_standup' => $approvedStandup,
            'merged' => $merged,
            'authored' => $authored,
            'standup_cleared_at' => $clearedAt === null ? null : $this->iso($clearedAt),
            'merged_cleared_at' => $mergedClearedAt === null ? null : $this->iso($mergedClearedAt),
            'stale_needs_review_count' => $staleNeedsReviewCount,
        ];
    }

    /**
     * The "my view" list filter: keep MRs I authored, and non-stale MRs I have
     * not reviewed yet (not mine and not yet approved by me). Stale MRs of
     * other authors are excluded unless `$includeStale` is true — stale MRs do
     * not require the user's approval. Shared by the full list and the
     * single-MR row patch so the two can never disagree.
     *
     * @param array<string, int|float|string|null> $mr
     * @param array<int, true> $approvedByUser
     */
    private function visibleToUser(
        array $mr,
        null|int $user,
        array $approvedByUser,
        int $now,
        bool $includeStale = false,
    ): bool {
        if ($user === null) {
            return true;
        }
        if ((int) $mr['author_id'] === $user) {
            return true;
        }
        if (array_key_exists((int) $mr['id'], $approvedByUser)) {
            return false;
        }

        return $includeStale || !KanbanClassifier::isStale($mr, $now);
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
     * @param array<int, array{
     *   id: int,
     *   path_with_namespace: string,
     *   name: string,
     *   avatar_url: string|null,
     *   default_branch: string|null
     * }> $projects
     * @param null|array{
     *   bucket: null|string,
     *   returned_after_changes: bool,
     *   new_commits_since_review: int,
     *   head_sha: null|string,
     *   reviewer_requested_changes: bool,
     *   user_unresolved_discussions: int,
     *   approved_by_user: bool,
     *   reviewed_by_user: bool
     * } $classification
     * @param null|list<array<string, int|float|string|null>> $allMrs
     *
     * @return array<string, mixed>
     */
    private function buildMrRow(
        array $mr,
        array $projects,
        Dataset $dataset,
        int $now,
        null|array $classification = null,
        null|array $allMrs = null,
    ): array {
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

        $mrWebUrl = $mr['web_url'] === null ? '' : (string) $mr['web_url'];
        $pipeline = $this->pipelineFor($dataset, $id, $mrWebUrl, $projectPath);
        $approvers = $this->approversFor($dataset, $id);
        $unresolvedDiscussions = $this->unresolvedDiscussionCount($dataset, $id);
        $approved = count($approvers) >= $this->requiredApprovals();
        $ready = $approved
            && ($pipeline['indicator'] === 'check' || $pipeline['indicator'] === 'warning')
            && $unresolvedDiscussions === 0;
        $mergeStatus = (string) ($mr['merge_status'] ?? '');
        $needsRebase = (int) ($mr['has_conflicts'] ?? 0) === 1
            || $mergeStatus === 'cannot_be_merged'
            || $mergeStatus === 'cannot_be_merged_recheck';
        $headSha = $classification !== null
            ? $classification['head_sha']
            : $this->kanbanClassifier->headShaFor($mr, $dataset);
        $targetBranch = ($mr['target_branch'] ?? null) === null ? null : (string) $mr['target_branch'];
        $sourceBranch = ($mr['source_branch'] ?? null) === null ? null : (string) $mr['source_branch'];
        $projectDefaultBranch = $project['default_branch'] ?? null;
        $isNonDefaultTarget = TargetBranchResolver::isNonDefaultTarget($targetBranch, $projectDefaultBranch);
        $targetMr = $isNonDefaultTarget
            ? TargetBranchResolver::toApiTargetMr(TargetBranchResolver::resolveTargetMr(
                $id,
                (int) $mr['project_id'],
                $targetBranch,
                $allMrs ?? $dataset->mrs,
            ))
            : null;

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
            'web_url' => $mrWebUrl,
            'age_seconds' => $ageSeconds,
            'time_to_first_approval_seconds' => $this->firstApprovalSeconds($dataset, $id, $createdAt),
            'commit_count' => count($commitShas),
            'commit_diff_urls' => $commitDiffUrls,
            'additions' => $commitStats['additions'],
            'deletions' => $commitStats['deletions'],
            'pipeline' => $pipeline,
            'pipeline_url' => $pipeline['url'],
            'approvers' => $approvers,
            'needs_rebase' => $needsRebase,
            'unresolved_discussions' => $unresolvedDiscussions,
            'approved' => $approved,
            'ready' => $ready,
            'labels' => $this->labelsFor($mr),
            'head_sha' => $headSha,
            'target_branch' => $targetBranch,
            'source_branch' => $sourceBranch,
            'is_non_default_target' => $isNonDefaultTarget,
            'target_mr' => $targetMr,
            'commits_behind_target' => ($mr['commits_behind_target'] ?? null) === null
                ? null
                : (int) $mr['commits_behind_target'],
            'kanban_bucket' => $classification['bucket'] ?? null,
            'returned_after_changes' => $classification['returned_after_changes'] ?? false,
            'new_commits_since_review' => $classification['new_commits_since_review'] ?? 0,
            'reviewer_requested_changes' => $classification['reviewer_requested_changes'] ?? false,
            'user_unresolved_discussions' => $classification['user_unresolved_discussions'] ?? 0,
            'approved_by_me' => $classification['approved_by_user'] ?? false,
            'reviewed_by_me' => $classification['reviewed_by_user'] ?? false,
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
     * @return array{id: int|null, status: string, indicator: string, tint: string|null, url: string|null}
     */
    private function pipelineFor(Dataset $dataset, int $mrId, string $mrWebUrl, string $projectPath): array
    {
        $pipelines = [];
        foreach ($dataset->pipelines as $pipeline) {
            if ((int) $pipeline['merge_request_id'] !== $mrId) {
                continue;
            }
            $rawWebUrl = $pipeline['web_url'] ?? null;
            $pipelines[] = [
                'id' => (int) $pipeline['id'],
                'status' => (string) $pipeline['status'],
                'web_url' => is_string($rawWebUrl) ? $rawWebUrl : null,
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

        $computed = PipelineIndicator::compute($pipelines, $jobs);
        $latest = PipelineIndicator::latest($pipelines);
        $latestId = $latest !== null ? $latest['id'] : null;
        $url = $latest !== null
            ? PipelineIndicator::deriveUrl(
                $latest['web_url'] ?? null,
                $mrWebUrl,
                $latest['id'],
                $this->gitlabUrl(),
                $projectPath,
            )
            : null;

        return [
            'id' => $latestId,
            'status' => $computed['status'],
            'indicator' => $computed['indicator'],
            'tint' => $computed['tint'],
            'url' => $url,
        ];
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
        return JiraTicket::normalizeBrowseBaseUrl(
            $this->runtimeConfig !== null ? $this->runtimeConfig->jiraUrl() : $this->config->jiraUrl,
        );
    }
}
