<?php

declare(strict_types=1);

namespace App\Review\Application\Refresh;

use App\Config\AppConfig;
use App\Config\RuntimeConfig;
use App\Review\Application\Sync\Synchronizer;
use App\Review\Infrastructure\GitLab\GitLabClientInterface;
use App\Review\Infrastructure\GitLab\GitLabException;
use App\Review\Infrastructure\GitLab\GitLabHealthService;
use App\Review\Infrastructure\Persistence\CronScheduleStore;
use App\Review\Infrastructure\Persistence\RefreshQueueStore;
use App\Review\Infrastructure\Slack\SlackNotifier;
use App\Shared\Infrastructure\Persistence\PortableTimestamp;
use Symfony\Component\Mercure\HubInterface;
use Symfony\Component\Mercure\Update;
use Throwable;

use function array_key_exists;
use function gmdate;
use function is_array;
use function is_int;
use function is_string;
use function json_encode;
use function sprintf;
use function strtolower;
use function trim;

use const DATE_ATOM;

/**
 * Drives one refresh cycle at a time (incremental or full). `tick()` does at
 * most one unit of work and returns whether it did anything, so the console
 * command can loop it and tests can step it deterministically.
 *
 * This process owns the whole GitLab RPS budget (`Client`'s blocking throttle)
 * for on-demand refreshes — both Incremental and Full modes funnel through it.
 */
final class RefreshWorker
{
    /** @var array<int, array<array-key, mixed>> mr_id => raw GitLab MR payload, for the running cycle. */
    private array $cyclePayloads = [];

    /**
     * Cached open MRs queued without a fresh GitLab payload (they did not
     * appear in the updated-since list); only their sub-resources are
     * re-fetched, after a per-MR state check so a merge/close that happened
     * before the list window is still observed.
     *
     * @var array<int, array{id: int, project_id: int, iid: int, author_id: int}>
     */
    private array $cycleCachedRefs = [];

    /** @var null|array<int, true> Set of fetched MR ids for a full cycle, reconciled at cycle end. */
    private null|array $cycleFullFetchedIds = null;

    /** @var null|(callable(string): void) */
    private $logCallback = null;

    public function __construct(
        private readonly RefreshQueueStore $queue,
        private readonly GitLabClientInterface $client,
        private readonly Synchronizer $synchronizer,
        private readonly SlackNotifier $slackNotifier,
        private readonly HubInterface $hub,
        private readonly AppConfig $config,
        private readonly null|RuntimeConfig $runtimeConfig = null,
        private readonly null|GitLabHealthService $healthService = null,
        private readonly null|CronScheduleStore $cronSchedules = null,
    ) {
    }

    /**
     * @param callable(string): void $callback
     */
    public function setLogCallback(callable $callback): void
    {
        $this->logCallback = $callback;
    }

    public function tick(int $now): bool
    {
        if (!$this->queue->isActive()) {
            return $this->maybeStartCycle($now);
        }

        return $this->processNextJob($now);
    }

    private function maybeStartCycle(int $now): bool
    {
        if (!$this->queue->hasPendingRequest()) {
            return false;
        }

        $userId = $this->queue->pendingUserId();
        $mode = $this->queue->pendingMode();
        $excludeUsers = $this->queue->pendingExcludeUsers();
        $this->queue->clearPending();

        // On a brand-new empty database (never synced, zero projects, zero open MRs),
        // promote an incremental request to a full backfill so projects and all open
        // + recent merged MRs are fetched immediately.
        if (
            $mode === RefreshQueueStore::MODE_INCREMENTAL
            && $this->synchronizer->lastSync() === null
            && $this->synchronizer->cachedProjectIds() === []
            && $this->synchronizer->openMergeRequestRefs($now) === []
        ) {
            $mode = RefreshQueueStore::MODE_FULL;
            $this->log('[refresh-worker] empty database detected; promoting incremental refresh to full backfill');
        }

        $this->queue->beginCycle($now, $userId, $mode, $excludeUsers);

        $this->cyclePayloads = [];
        $this->cycleCachedRefs = [];
        $this->cycleFullFetchedIds = null;

        try {
            if ($mode === RefreshQueueStore::MODE_FULL) {
                $this->seedFullCycle($now);
            } else {
                $this->seedIncrementalCycle($now);
            }
            $this->healthService?->reportSuccess($now);
        } catch (GitLabException $e) {
            $this->log('[refresh-worker] cycle seed failed (' . $mode . '): ' . $e->getMessage());
            $this->healthService?->reportFailure($e, $now, 'refresh_worker');
            $this->queue->endCycle($now);
            $this->publish('refresh', [
                'type' => 'cycle_done',
                'mode' => $mode,
                'total' => 0,
                'done' => 0,
                'error' => $e->getMessage(),
            ]);

            return true;
        }

        $total = $this->queue->totalCount();
        $this->log(sprintf('[refresh-worker] cycle_started mode=%s total=%d', $mode, $total));
        $this->publish('refresh', [
            'type' => 'cycle_started',
            'mode' => $mode,
            'total' => $total,
            'mr_ids' => $this->queue->orderedQueuedMrIds($userId, $now),
        ]);

        return true;
    }

    private function seedIncrementalCycle(int $now): void
    {
        $lastSync = $this->synchronizer->lastSync() ?? ($now - 60);
        // state=all (not opened-only): an MR merged since the last sync no
        // longer appears in the opened list, and the cached-ref tier below
        // only re-fetches sub-resources without touching the MR's state — so
        // the list call is the only place the merged transition is observed.
        $mrs = $this->client->groupMergeRequests($this->gitlabGroup(), [
            'state' => 'all',
            'updated_after' => gmdate(DATE_ATOM, $lastSync - 60),
        ]);

        $allowedProjects = $this->synchronizer->cachedProjectIds();
        $hiddenAuthors = $this->queue->universallyHiddenAuthors($now);
        $skippedHidden = 0;

        foreach ($mrs as $mr) {
            if (!is_array($mr)) {
                continue;
            }
            $id = $this->intValue($mr, 'id');
            $projectId = $this->intValue($mr, 'project_id');
            if ($id === 0 || ($allowedProjects !== [] && !array_key_exists($projectId, $allowedProjects))) {
                continue;
            }

            $state = $this->stringValue($mr, 'state');
            if ($state === 'closed') {
                $this->synchronizer->removeMergeRequest($id);
                $this->publish('data', ['type' => 'changed', 'mr_id' => $id]);
                continue;
            }
            if ($state === 'merged') {
                // Record the merge (state, merged_at) so the MR leaves the
                // board; sub-resources are already cached from when it was
                // open, so no refresh is queued. The changed event makes the
                // frontend refetch the row, get a 404, and drop it.
                $this->synchronizer->storeMergeRequestRow($mr);
                $this->publish('data', ['type' => 'changed', 'mr_id' => $id]);
                continue;
            }

            if ($hiddenAuthors !== [] && $this->isAuthorHiddenFromPayload($mr, $hiddenAuthors)) {
                ++$skippedHidden;
                continue;
            }

            $isNew = !$this->synchronizer->isMergeRequestCached($id);
            $this->cyclePayloads[$id] = $mr;
            $this->queue->enqueue($id, $isNew, $now);
        }

        // Every other cached open non-stale MR joins the cycle too (the "rest"
        // tier; stale MRs are left to the nightly full sync).
        foreach ($this->synchronizer->openMergeRequestRefs($now) as $ref) {
            if (array_key_exists($ref['id'], $this->cyclePayloads)) {
                continue;
            }
            if ($allowedProjects !== [] && !array_key_exists($ref['project_id'], $allowedProjects)) {
                continue;
            }
            if ($hiddenAuthors !== [] && array_key_exists((string) $ref['author_id'], $hiddenAuthors)) {
                ++$skippedHidden;
                continue;
            }
            $this->cycleCachedRefs[$ref['id']] = $ref;
            $this->queue->enqueue($ref['id'], false, $now);
        }

        if ($skippedHidden > 0) {
            $this->log(sprintf(
                '[refresh-worker] skipped %d MR(s) authored by universally hidden user(s)',
                $skippedHidden,
            ));
        }
    }

    /**
     * Full backfill cycle executed through `app:refresh-worker` so it obeys
     * `GITLAB_RPS` and streams per-MR progress over Mercure SSE.
     */
    private function seedFullCycle(int $now): void
    {
        $projectsById = $this->synchronizer->fetchProjects();
        $allowedFilter = $this->gitlabProjects();
        $window = $now - ($this->config->retentionDays * 86400);

        $opened = $this->client->groupMergeRequests($this->gitlabGroup(), ['state' => 'opened']);
        $merged = $this->client->groupMergeRequests($this->gitlabGroup(), [
            'state' => 'merged',
            'updated_after' => gmdate(DATE_ATOM, $window),
        ]);

        $fetchedIds = [];
        foreach ([[$opened, true], [$merged, false]] as [$list, $isOpenList]) {
            foreach ($list as $mr) {
                $id = $this->intValue($mr, 'id');
                $projectId = $this->intValue($mr, 'project_id');
                if ($id === 0) {
                    continue;
                }
                if ($allowedFilter !== [] && !array_key_exists($projectId, $projectsById)) {
                    continue;
                }
                if (array_key_exists($id, $fetchedIds)) {
                    continue;
                }
                $fetchedIds[$id] = true;

                // Prioritize open MRs ahead of historical merged MRs so the
                // live dashboard table & Kanban populate first during backfill.
                $isNew = $isOpenList && !$this->synchronizer->isMergeRequestCached($id);
                $this->cyclePayloads[$id] = $mr;
                $this->queue->enqueue($id, $isNew, $isOpenList ? $now + 10_000 : $now);
            }
        }

        $this->cycleFullFetchedIds = $fetchedIds;
    }

    private function processNextJob(int $now): bool
    {
        // Drop any cached MRs whose authors became universally hidden mid-cycle
        // during an incremental refresh before claiming the next row.
        if ($this->queue->activeMode() === RefreshQueueStore::MODE_INCREMENTAL) {
            foreach ($this->queue->dropUniversallyHiddenQueued($now) as $droppedMrId) {
                $this->publish('refresh', ['type' => 'done', 'mr_id' => $droppedMrId]);
            }
        }

        $job = $this->queue->claimNextJob($this->queue->activeUserId(), $now);
        if ($job === null) {
            $status = $this->queue->status();
            if ($this->cycleFullFetchedIds !== null) {
                $this->synchronizer->reconcileMrs($this->cycleFullFetchedIds);
            }
            $this->synchronizer->markLastSync($now);
            $this->queue->endCycle($now);
            if ($this->cronSchedules !== null) {
                $existingNightly = $this->cronSchedules->find(CronScheduleStore::JOB_NIGHTLY_SYNC, $now);
                if ($existingNightly !== null && $existingNightly['has_active_error']) {
                    $this->cronSchedules->dismissError(CronScheduleStore::JOB_NIGHTLY_SYNC, $now);
                    $this->publish('system', [
                        'type' => 'cron_error_dismissed',
                        'job_key' => CronScheduleStore::JOB_NIGHTLY_SYNC,
                        'dismissed_at' => PortableTimestamp::toIso($now),
                    ]);
                }
            }
            $this->log(sprintf(
                '[refresh-worker] cycle_done mode=%s done=%d/%d',
                $status['mode'],
                $status['done'],
                $status['total'],
            ));
            $this->publish('refresh', [
                'type' => 'cycle_done',
                'mode' => $status['mode'],
                'total' => $status['total'],
                'done' => $status['done'],
            ]);
            $this->publish('data', [
                'type' => 'sync_complete',
                'source' => 'refresh_worker',
                'mode' => $status['mode'],
                'total' => $status['total'],
                'done' => $status['done'],
            ]);
            $this->cyclePayloads = [];
            $this->cycleCachedRefs = [];
            $this->cycleFullFetchedIds = null;

            return true;
        }

        $mrId = $job['mr_id'];
        $mr = $this->cyclePayloads[$mrId] ?? null;
        $ref = $this->cycleCachedRefs[$mrId] ?? null;

        // Also drop brand-new (not yet cached in merge_requests) MRs whose
        // author became universally hidden mid-cycle without calling GitLab.
        if ($this->queue->activeMode() === RefreshQueueStore::MODE_INCREMENTAL) {
            $hiddenAuthors = $this->queue->universallyHiddenAuthors($now);
            $isHidden = $hiddenAuthors !== [] && (
                ($mr !== null && $this->isAuthorHiddenFromPayload($mr, $hiddenAuthors))
                || ($ref !== null && array_key_exists((string) $ref['author_id'], $hiddenAuthors))
            );
            if ($isHidden) {
                $this->queue->removeQueued($mrId);
                $this->publish('refresh', ['type' => 'done', 'mr_id' => $mrId]);

                return true;
            }
        }

        if ($mr === null && $ref === null) {
            $this->queue->markFailed($mrId);

            return true;
        }

        $onProgress = function (int $done, int $expected) use ($mrId): void {
            $this->queue->recordProgress($mrId, $done, $expected);
            $this->publish('refresh', [
                'type' => 'progress',
                'mr_id' => $mrId,
                'requests_done' => $done,
                'requests_expected' => $expected,
            ]);
        };

        try {
            if ($mr !== null) {
                $this->synchronizer->syncMergeRequestForRefresh($mr, $onProgress);
            } else {
                $this->processCachedRef($ref, $onProgress);
            }
            $this->queue->markDone($mrId);
            $this->healthService?->reportSuccess($now);
            $this->publish('refresh', ['type' => 'done', 'mr_id' => $mrId]);
            $this->publish('data', ['type' => 'changed', 'mr_id' => $mrId]);

            if ($job['is_new'] && ($mr === null || $this->stringValue($mr, 'state') === 'opened')) {
                $this->slackNotifier->notifyNewMr($mrId);
            }
        } catch (GitLabException $e) {
            $this->log(sprintf('[refresh-worker] mr=%d failed: %s', $mrId, $e->getMessage()));
            $this->queue->markFailed($mrId);
            $this->healthService?->reportFailure($e, $now, 'refresh_worker');
        }

        return true;
    }

    /**
     * A cached-open MR the updated-since list did not return. Its main row is
     * assumed current, but the state may have changed outside the list window
     * (e.g. an MR merged before the last sync): verify with one GET and
     * correct the transition before re-fetching sub-resources.
     *
     * @param array{id: int, project_id: int, iid: int, author_id: int} $ref
     * @param callable(int, int): void $onProgress
     */
    private function processCachedRef(array $ref, callable $onProgress): void
    {
        $fresh = $this->client->mergeRequest($ref['project_id'], $ref['iid']);
        $state = $this->stringValue($fresh, 'state');

        if ($state === 'merged') {
            $this->synchronizer->storeMergeRequestRow($fresh);

            return;
        }
        if ($state === 'closed') {
            $this->synchronizer->removeMergeRequest($ref['id']);

            return;
        }

        $this->synchronizer->syncMergeRequestForRefresh($fresh, $onProgress);
    }

    private function log(string $message): void
    {
        if ($this->logCallback !== null) {
            ($this->logCallback)($message);
        }
    }

    /**
     * @param array<string, mixed> $payload
     */
    private function publish(string $topic, array $payload): void
    {
        try {
            $this->hub->publish(new Update($topic, (string) json_encode($payload)));
        } catch (Throwable) {
        }
    }

    private function gitlabGroup(): string
    {
        return $this->runtimeConfig !== null ? $this->runtimeConfig->gitlabGroup() : $this->config->gitlabGroup;
    }

    /**
     * @return list<string>
     */
    private function gitlabProjects(): array
    {
        return $this->runtimeConfig !== null ? $this->runtimeConfig->gitlabProjects() : $this->config->gitlabProjects;
    }

    /**
     * @param array<array-key, mixed> $mr
     * @param array<string, true> $hiddenAuthors
     */
    private function isAuthorHiddenFromPayload(array $mr, array $hiddenAuthors): bool
    {
        $author = $mr['author'] ?? null;
        if (!is_array($author)) {
            return false;
        }
        $authorId = $this->intValue($author, 'id');
        if ($authorId > 0 && array_key_exists((string) $authorId, $hiddenAuthors)) {
            return true;
        }
        $username = strtolower(trim($this->stringValue($author, 'username')));

        return $username !== '' && array_key_exists($username, $hiddenAuthors);
    }

    /**
     * @param array<array-key, mixed> $data
     */
    private function intValue(array $data, string $key): int
    {
        $value = $data[$key] ?? null;
        if (is_int($value)) {
            return $value;
        }
        if (is_string($value)) {
            return (int) $value;
        }

        return 0;
    }

    /**
     * @param array<array-key, mixed> $data
     */
    private function stringValue(array $data, string $key): string
    {
        $value = $data[$key] ?? null;

        return is_string($value) ? $value : '';
    }
}
