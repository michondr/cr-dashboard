<?php

declare(strict_types=1);

namespace App\Tests\Integration;

use App\Config\AppConfig;
use App\Controller\PresenceController;
use App\Review\Application\Refresh\RefreshWorker;
use App\Review\Application\Sync\Synchronizer;
use App\Review\Infrastructure\Mercure\MercureSubscriptionReaderInterface;
use App\Review\Infrastructure\Mercure\PresenceService;
use App\Review\Infrastructure\Persistence\ActiveWatcherStore;
use App\Review\Infrastructure\Persistence\DbalApprovalRepository;
use App\Review\Infrastructure\Persistence\DbalCommitRepository;
use App\Review\Infrastructure\Persistence\DbalDiscussionRepository;
use App\Review\Infrastructure\Persistence\DbalMergeRequestRepository;
use App\Review\Infrastructure\Persistence\DbalPipelineRepository;
use App\Review\Infrastructure\Persistence\DbalProjectRepository;
use App\Review\Infrastructure\Persistence\DbalUserRepository;
use App\Review\Infrastructure\Persistence\RefreshQueueStore;
use App\Review\Infrastructure\Persistence\StandupClearStore;
use App\Review\Infrastructure\Persistence\UserReviewStateStore;
use App\Review\Infrastructure\Slack\SlackNotifier;
use App\Shared\Infrastructure\Persistence\ConnectionFactory;
use App\Shared\Infrastructure\Persistence\DbRows;
use App\Shared\Infrastructure\Persistence\PortableTimestamp;
use App\Shared\Infrastructure\Persistence\SyncStateStore;
use App\Tests\Support\FakeGitLabClient;
use App\Tests\Support\FakeHub;
use App\Tests\Support\TestAppConfig;
use App\Tests\Support\TestSchema;
use Doctrine\DBAL\Connection;
use PHPUnit\Framework\TestCase;
use Symfony\Component\HttpFoundation\Request;

use function array_column;
use function array_filter;
use function array_key_last;
use function array_slice;
use function array_values;
use function json_encode;
use function strtotime;
use function time;

final class RefreshWorkerTest extends TestCase
{
    private AppConfig $config;
    private Connection $connection;
    private FakeGitLabClient $client;
    private Synchronizer $synchronizer;
    private RefreshQueueStore $queue;
    private FakeHub $hub;
    private RefreshWorker $worker;

    protected function setUp(): void
    {
        $this->config = TestAppConfig::create();
        $this->client = new FakeGitLabClient();
        TestSchema::migrate($this->config);
        $this->connection = (new ConnectionFactory($this->config))->create();
        $this->synchronizer = $this->createSynchronizer();
        $this->queue = new RefreshQueueStore($this->connection);
        $this->hub = new FakeHub();
        $slackNotifier = new SlackNotifier($this->connection, new SyncStateStore($this->connection), $this->config);
        $this->worker = new RefreshWorker(
            $this->queue,
            $this->client,
            $this->synchronizer,
            $slackNotifier,
            $this->hub,
            $this->config,
        );

        $this->client->projects = [
            ['id' => 1, 'path_with_namespace' => 'group/proj'],
        ];
    }

    public function testIdleTickDoesNothingWithoutAPendingRequest(): void
    {
        self::assertFalse($this->worker->tick(1000));
    }

    public function testACycleListsFetchesAndCompletesEachQueuedMr(): void
    {
        $this->seedCachedMr(101, 1, updated: '2026-08-01T09:00:00+00:00');
        $this->client->mergeRequests['all'] = [
            $this->mr(101, '2026-08-05T09:00:00+00:00'),
        ];

        $this->queue->requestCycle(1000, null);

        self::assertTrue($this->worker->tick(1000)); // starts cycle: cheap list call
        self::assertTrue($this->queue->isActive());
        self::assertSame(1, $this->client->groupMergeRequestsCalls);

        self::assertTrue($this->worker->tick(1001)); // fetches the one queued MR
        self::assertTrue($this->worker->tick(1002)); // notices the queue is empty, ends the cycle

        self::assertFalse($this->queue->isActive());
        self::assertSame('done', $this->value('SELECT state FROM refresh_queue WHERE mr_id = 101'));

        $doneEvents = array_values(array_filter(
            $this->hub->published,
            static fn (array $event): bool => $event['topic'] === 'refresh' && $event['data']['type'] === 'done',
        ));
        self::assertCount(1, $doneEvents);
        self::assertSame(101, $doneEvents[0]['data']['mr_id']);

        $changedEvents = array_values(array_filter(
            $this->hub->published,
            static fn (array $event): bool => $event['topic'] === 'data' && $event['data']['type'] === 'changed',
        ));
        self::assertCount(1, $changedEvents);
        self::assertSame(101, $changedEvents[0]['data']['mr_id']);

        $syncCompleteEvents = array_values(array_filter(
            $this->hub->published,
            static fn (array $event): bool => $event['topic'] === 'data' && $event['data']['type'] === 'sync_complete',
        ));
        self::assertCount(1, $syncCompleteEvents);
        self::assertSame(1002, $this->synchronizer->lastSync());
    }

    public function testNewlyDiscoveredMrsAreQueuedFirstAndFlaggedIsNew(): void
    {
        $this->seedCachedMr(101, 1, updated: '2026-08-01T09:00:00+00:00');
        $this->client->mergeRequests['all'] = [
            $this->mr(101, '2026-08-01T09:00:00+00:00'),
            $this->mr(202, '2026-08-05T09:00:00+00:00'),
        ];

        $this->queue->requestCycle(1000, null);
        $this->worker->tick(1000);

        $job = $this->queue->nextQueuedJob(null);
        self::assertNotNull($job);
        self::assertSame(202, $job['mr_id']);
        self::assertTrue($job['is_new']);
    }

    public function testCachedOpenMrsNotInTheUpdatedListStillJoinTheCycle(): void
    {
        $this->seedCachedMr(101, 1, updated: '2026-08-01T09:00:00+00:00');
        $this->seedCachedMr(102, 2, updated: '2026-07-01T09:00:00+00:00');
        // Only 101 was updated since the last sync; 102 must still be queued
        // (approvals/discussions can change without bumping updated_at).
        $this->client->mergeRequests['all'] = [
            $this->mr(101, '2026-08-05T09:00:00+00:00'),
        ];
        // 102 joins the cached-ref tier, whose per-MR state check needs a
        // single-MR payload.
        $this->client->mergeRequestByIid[102] = $this->mr(102, '2026-07-01T09:00:00+00:00');

        $this->queue->requestCycle(1000, null);
        $this->worker->tick(1000);

        self::assertSame(
            2,
            (int) $this->value('SELECT COUNT(*) FROM refresh_queue'),
        );

        while ($this->queue->isActive()) {
            $this->worker->tick(1001);
        }

        self::assertSame('done', $this->value('SELECT state FROM refresh_queue WHERE mr_id = 101'));
        self::assertSame('done', $this->value('SELECT state FROM refresh_queue WHERE mr_id = 102'));

        $doneIds = array_column(
            array_values(array_filter(
                $this->hub->published,
                static fn (array $event): bool => $event['topic'] === 'refresh' && $event['data']['type'] === 'done',
            )),
            'data',
        );
        self::assertCount(2, $doneIds);
    }

    public function testStaleCachedMrsAreLeftToTheNightlySync(): void
    {
        $now = (int) strtotime('2026-08-20T12:00:00+00:00');
        $this->seedCachedMr(101, 1, updated: '2026-08-10T09:00:00+00:00');
        // Created >60 days ago: stale, must not be queued by a refresh cycle.
        $this->seedCachedMr(102, 2, updated: '2026-05-01T09:00:00+00:00');
        $this->client->mergeRequests['all'] = [];
        // 101 is a cached-ref job here (the list is empty), so the state
        // check needs a single-MR payload.
        $this->client->mergeRequestByIid[101] = $this->mr(101, '2026-08-10T09:00:00+00:00');

        $this->queue->requestCycle($now, null);
        $this->worker->tick($now);

        $queuedIds = array_column(
            $this->rows('SELECT mr_id FROM refresh_queue'),
            'mr_id',
        );
        self::assertContains(101, $queuedIds);
        self::assertNotContains(102, $queuedIds);
    }

    public function testCycleStartedBroadcastsTheOrderedQueuedMrIds(): void
    {
        $this->seedCachedMr(101, 1, updated: '2026-08-01T09:00:00+00:00');
        $this->client->mergeRequests['all'] = [
            $this->mr(101, '2026-08-01T09:00:00+00:00'),
            $this->mr(202, '2026-08-05T09:00:00+00:00'),
        ];

        $this->queue->requestCycle(1000, null);
        $this->worker->tick(1000);

        $cycleStarted = array_values(array_filter(
            $this->hub->published,
            static fn (array $event): bool => $event['topic'] === 'refresh'
                && $event['data']['type'] === 'cycle_started',
        ));
        self::assertCount(1, $cycleStarted);
        self::assertSame([202, 101], $cycleStarted[0]['data']['mr_ids']);
    }

    public function testClosedMrsSurfacedByTheListCallAreRemovedFromTheCache(): void
    {
        // Parity with Synchronizer::incremental(): the list call is state=all,
        // so a closed transition is a normal occurrence and must not stay
        // cached or get queued for a sub-resource fetch.
        $this->seedCachedMr(101, 1, updated: '2026-08-01T09:00:00+00:00');
        $closed = $this->mr(101, '2026-08-05T09:00:00+00:00');
        $closed['state'] = 'closed';
        $this->client->mergeRequests['all'] = [$closed];

        $this->queue->requestCycle(1000, null);
        $this->worker->tick(1000);

        self::assertSame(0, $this->rowCount('SELECT COUNT(*) FROM merge_requests'));
        self::assertSame(0, $this->rowCount('SELECT COUNT(*) FROM refresh_queue'));
        $changed = array_values(array_filter(
            $this->hub->published,
            static fn (array $event): bool => $event['topic'] === 'data' && $event['data']['type'] === 'changed',
        ));
        self::assertCount(1, $changed);
        self::assertSame(101, $changed[0]['data']['mr_id']);
    }

    public function testMergedMrsSurfacedByTheListCallLeaveTheBoard(): void
    {
        // An MR merged since the last sync appears in the state=all list with
        // state=merged. Its cached row must be corrected so it stops showing
        // on the board, and it must not be queued for a sub-resource refresh
        // (those are already cached from when it was open). A `changed` event
        // tells the frontend to refetch the row, which now 404s.
        $this->seedCachedMr(101, 1, updated: '2026-08-01T09:00:00+00:00');
        $merged = $this->mr(101, '2026-08-05T09:00:00+00:00');
        $merged['state'] = 'merged';
        $merged['merged_at'] = '2026-08-05T10:00:00+00:00';
        $this->client->mergeRequests['all'] = [$merged];

        $this->queue->requestCycle(1000, null);
        $this->worker->tick(1000);

        self::assertSame(
            'merged',
            $this->value('SELECT state FROM merge_requests WHERE id = 101'),
        );
        self::assertSame(0, $this->rowCount('SELECT COUNT(*) FROM refresh_queue'), 'merged MR is not refreshed');

        $changed = array_values(array_filter(
            $this->hub->published,
            static fn (array $event): bool => $event['topic'] === 'data' && $event['data']['type'] === 'changed',
        ));
        self::assertCount(1, $changed);
        self::assertSame(101, $changed[0]['data']['mr_id']);
    }

    public function testCachedMrMergedBeforeTheListWindowIsCorrectedByTheStateCheck(): void
    {
        // The MR was merged before the last sync, so the updated-since list
        // (updated_after = lastSync - 60) does not return it and its cached
        // row is still "opened". The cached-ref tier's per-MR state check is
        // the only observer of the transition — without it the MR would linger
        // on the board until the nightly reconcile.
        $this->seedCachedMr(101, 1, updated: '2026-08-01T09:00:00+00:00');
        $this->client->mergeRequests['all'] = [];
        $merged = $this->mr(101, '2026-08-01T09:00:00+00:00');
        $merged['state'] = 'merged';
        $merged['merged_at'] = '2026-08-01T10:00:00+00:00';
        $this->client->mergeRequestByIid[101] = $merged;

        $this->queue->requestCycle(1000, null);
        $this->worker->tick(1000); // list call: empty, so 101 joins the cached-ref tier
        $this->worker->tick(1001); // state check observes the merge

        self::assertSame('merged', $this->value('SELECT state FROM merge_requests WHERE id = 101'));
        self::assertSame('done', $this->value('SELECT state FROM refresh_queue WHERE mr_id = 101'));
        self::assertSame(1, $this->client->mergeRequestCalls);
        self::assertSame(0, $this->client->subResourceFetches, 'merged MR needs no sub-resource refresh');

        $changed = array_values(array_filter(
            $this->hub->published,
            static fn (array $event): bool => $event['topic'] === 'data' && $event['data']['type'] === 'changed',
        ));
        self::assertCount(1, $changed);
        self::assertSame(101, $changed[0]['data']['mr_id']);
    }

    public function testCachedMrClosedBeforeTheListWindowIsRemovedByTheStateCheck(): void
    {
        // Same gap as the merged variant, for the closed transition: the
        // cached row must not keep showing as "opened" on the board.
        $this->seedCachedMr(101, 1, updated: '2026-08-01T09:00:00+00:00');
        $this->client->mergeRequests['all'] = [];
        $closed = $this->mr(101, '2026-08-01T09:00:00+00:00');
        $closed['state'] = 'closed';
        $closed['closed_at'] = '2026-08-01T10:00:00+00:00';
        $this->client->mergeRequestByIid[101] = $closed;

        $this->queue->requestCycle(1000, null);
        $this->worker->tick(1000);
        $this->worker->tick(1001);

        self::assertSame(0, $this->rowCount('SELECT COUNT(*) FROM merge_requests'));
        self::assertSame(1, $this->client->mergeRequestCalls);
        self::assertSame(0, $this->client->subResourceFetches);
    }

    public function testProgressEventsAreEmittedAfterEachSubResourceFetch(): void
    {
        $this->seedCachedMr(101, 1, updated: '2026-08-01T09:00:00+00:00');
        $this->client->mergeRequests['all'] = [
            $this->mr(101, '2026-08-05T09:00:00+00:00'),
        ];
        $this->queue->requestCycle(1000, null);
        $this->worker->tick(1000);
        $this->worker->tick(1001);

        $progress = array_column(
            array_filter(
                $this->hub->published,
                static fn (array $event): bool => $event['topic'] === 'refresh'
                    && $event['data']['type'] === 'progress',
            ),
            'data',
        );

        self::assertNotEmpty($progress);
        self::assertSame(4, $progress[0]['requests_expected']);
        self::assertSame(4, $progress[array_key_last($progress)]['requests_done']);
    }

    public function testFullRefreshModeFetchesProjectsOpenedMergedAndReconcilesDroppedMrs(): void
    {
        // Stale/dropped cached MR 999 is no longer returned by GitLab full backfill.
        $this->seedCachedMr(999, 1, updated: '2026-08-01T09:00:00+00:00');
        $this->client->mergeRequests['opened'] = [
            $this->mr(301, '2026-08-05T09:00:00+00:00'),
        ];
        $merged = $this->mr(302, '2026-08-04T09:00:00+00:00');
        $merged['state'] = 'merged';
        $merged['merged_at'] = '2026-08-04T12:00:00+00:00';
        $this->client->mergeRequests['merged'] = [$merged];

        $this->queue->requestCycle(2000, null, RefreshQueueStore::MODE_FULL);
        self::assertTrue($this->worker->tick(2000));
        self::assertSame(1, $this->client->groupProjectsCalls);
        self::assertSame(RefreshQueueStore::MODE_FULL, $this->queue->activeMode());

        while ($this->queue->isActive()) {
            $this->worker->tick(2001);
        }

        // 301 and 302 synced; 999 reconciled out of cache.
        self::assertSame(2, $this->rowCount('SELECT COUNT(*) FROM merge_requests'));
        self::assertSame(0, $this->rowCount('SELECT COUNT(*) FROM merge_requests WHERE id = 999'));
        self::assertSame('2001', $this->value("SELECT value FROM sync_state WHERE key = 'last_sync'"));

        $started = array_values(array_filter(
            $this->hub->published,
            static fn (array $e): bool => $e['topic'] === 'refresh' && $e['data']['type'] === 'cycle_started',
        ));
        self::assertCount(1, $started);
        self::assertSame(RefreshQueueStore::MODE_FULL, $started[0]['data']['mode']);
    }

    public function testIncrementalOnEmptyDbAutoPromotesToFullAndPrioritizesOpenMrsFirst(): void
    {
        $this->client->mergeRequests['opened'] = [
            $this->mr(401, '2026-08-05T09:00:00+00:00'),
        ];
        $merged = $this->mr(402, '2026-08-04T09:00:00+00:00');
        $merged['state'] = 'merged';
        $merged['merged_at'] = '2026-08-04T12:00:00+00:00';
        $this->client->mergeRequests['merged'] = [$merged];

        // Request incremental on a completely empty DB (no last_sync, no projects, no MRs).
        $this->queue->requestCycle(3000, null, RefreshQueueStore::MODE_INCREMENTAL);
        self::assertTrue($this->worker->tick(3000));
        self::assertSame(RefreshQueueStore::MODE_FULL, $this->queue->activeMode());
        self::assertSame(1, $this->client->groupProjectsCalls);
        // Open MR 401 is popped before historical merged MR 402.
        self::assertSame([401, 402], $this->queue->orderedQueuedMrIds(null));

        while ($this->queue->isActive()) {
            $this->worker->tick(3001);
        }

        self::assertSame(1, $this->rowCount('SELECT COUNT(*) FROM projects'));
        self::assertSame(2, $this->rowCount('SELECT COUNT(*) FROM merge_requests'));
        self::assertSame('3001', $this->value("SELECT value FROM sync_state WHERE key = 'last_sync'"));
    }

    public function testWatcherAwareQueueOrdersAllFourTiersDynamicallyAcrossSingleMultiAndNoWatchers(): void
    {
        $now = (int) strtotime('2026-12-22T12:00:00+00:00');
        $day = 86400;

        // Users: 1=Alice, 2=Bob, 3=Carol, 4=HiddenBot
        foreach ([[1, 'alice'], [2, 'bob'], [3, 'carol'], [4, 'hiddenbot']] as [$uid, $uname]) {
            $this->connection->executeStatement(
                'INSERT INTO users (id, name, username, avatar_url) VALUES (?, ?, ?, NULL)',
                [$uid, $uname, $uname],
            );
        }

        $insertMr = function (
            int $id,
            int $authorId,
            int $createdAt,
            int $updatedAt,
            string $headSha = 'sha_base',
        ): void {
            $this->connection->executeStatement(
                "INSERT INTO merge_requests
                    (id, iid, project_id, author_id, title, state, created_at, updated_at, web_url, head_sha)
                 VALUES (?, ?, 1, ?, ?, 'opened', ?, ?, '', ?)",
                [
                    $id,
                    $id,
                    $authorId,
                    'MR ' . $id,
                    PortableTimestamp::toStorage($createdAt),
                    PortableTimestamp::toStorage($updatedAt),
                    $headSha,
                ],
            );
        };

        // Tier 1: 901 is brand-new (is_new = true, not in merge_requests yet)
        // Tier 2: Alice's authored MRs: 902 (non-stale), 903 (stale > 60d)
        $insertMr(902, 1, $now - (2 * $day), $now - 600);
        $insertMr(903, 1, $now - (70 * $day), $now - 500);
        // Tier 3a (Left: Rejected by Alice): 904 authored by Bob, requested_changes at same head_sha
        $insertMr(904, 2, $now - (3 * $day), $now - 800, 'sha_904');
        // Tier 3b (Middle: Returned after changes for Alice): 905 authored by Bob, newer head_sha after rejection
        $insertMr(905, 2, $now - (3 * $day), $now - 900, 'sha_905_new');
        // Tier 3b (Middle: Untouched Needs review for Alice): 906 authored by Carol
        $insertMr(906, 3, $now - (1 * $day), $now - 700);
        // Tier 3c (Right: Approved Standup for Alice): 907 authored by Carol
        $insertMr(907, 3, $now - (2 * $day), $now - 200);
        // Tier 4: HiddenBot's MR (908) hidden by Alice + Carol's stale MR (909, >60d) + cleared approved MR (910)
        $insertMr(908, 4, $now - (1 * $day), $now - 50);
        $insertMr(909, 3, $now - (65 * $day), $now - 400);
        $insertMr(910, 3, $now - (2 * $day), $now - 100);

        $reviewStates = new UserReviewStateStore($this->connection);
        $reviewStates->recordRequestChanges(904, 1, 'sha_904', $now - 1000, $now - 1000);
        $reviewStates->recordRequestChanges(905, 1, 'sha_905_old', $now - 2000, $now - 2000);

        $this->connection->executeStatement(
            'INSERT INTO approvals (merge_request_id, user_id, created_at) VALUES (907, 1, ?), (910, 1, ?)',
            [PortableTimestamp::toStorage($now - 300), PortableTimestamp::toStorage($now - 500)],
        );
        $standupClears = new StandupClearStore($this->connection);
        $standupClears->clearForUser(1, [910], $now - 400);

        // Enqueue all 10 MRs in scrambled order
        $this->queue->beginCycle($now, null);
        foreach ([910, 909, 908, 907, 906, 905, 904, 903, 902, 901] as $mrId) {
            $this->queue->enqueue($mrId, $mrId === 901, $now);
        }

        // Alice is watching and hiding 'hiddenbot'
        $watchers = new ActiveWatcherStore($this->connection);
        $watchers->heartbeat('tab-alice', null, 'alice', ['hiddenbot'], $now);

        // Expected exact order for Alice:
        // Tier 1 (new): 901
        // Tier 2 (Alice authored: non-stale 902, then stale 903)
        // Tier 3a (Rejected): 904
        // Tier 3b (Returned 905, then untouched Needs review 906)
        // Tier 3c (Approved Standup): 907
        // Tier 3 stale (stale Needs review): 909
        // Tier 4 (rest — hidden user 908 & cleared approved 910, newest updated first -> 908 then 910)
        self::assertSame(
            [901, 902, 903, 904, 905, 906, 907, 909, 908, 910],
            $this->queue->orderedQueuedMrIds(null, $now),
        );

        // Pop Tier 1 (901), then dynamically switch watcher mid-cycle from Alice to Bob!
        $first = $this->queue->nextQueuedJob(null, $now);
        self::assertNotNull($first);
        self::assertSame(901, $first['mr_id']);
        $this->queue->markDone(901);

        $watchers->heartbeat('tab-alice', 2, 'bob', [], $now + 5);
        // Immediately on next dequeue, Bob's own authored MRs (904, 905) jump to Tier 2 ahead of Alice's (902)!
        $nextForBob = $this->queue->nextQueuedJob(null, $now + 5);
        self::assertNotNull($nextForBob);
        self::assertSame(904, $nextForBob['mr_id']);

        // Multi-watcher: BOTH Alice and Bob watching simultaneously -> best (lowest) tier wins!
        // Alice's authored (902, 903) and Bob's authored (904, 905) are all Tier 2 (non-stale first)
        $watchers->heartbeat('tab-alice-2', 1, 'alice', ['hiddenbot'], $now + 10);
        $multiOrder = $this->queue->orderedQueuedMrIds(null, $now + 10);
        self::assertSame([902, 904, 905, 903], array_values(array_slice($multiOrder, 0, 4)));

        // Expired watchers (>90s TTL) fall back cleanly: non-stale open MRs before stale MRs (903, 909)
        $afterTtl = $now + 10 + ActiveWatcherStore::TTL_SECONDS + 5;
        $fallbackOrder = $this->queue->orderedQueuedMrIds(null, $afterTtl);
        // Stale MRs (903, 909) must be at the very end when nobody is watching
        self::assertSame([909, 903], array_values(array_slice($fallbackOrder, -2)));
    }

    public function testPresenceControllerWatchHeartbeatAndLeaveEndpoints(): void
    {
        $watchers = new ActiveWatcherStore($this->connection);
        $reader = new class () implements MercureSubscriptionReaderInterface {
            public function activeSubscriberCount(string $topic): int
            {
                return 2;
            }
        };
        $controller = new PresenceController(new PresenceService($reader), $watchers);

        $hbBody = (string) json_encode([
            'client_id' => 'tab-1',
            'user_id' => 7,
            'username' => 'alice',
            'hidden_users' => ['bot'],
        ]);
        $hbReq = Request::create(
            '/api/presence/watch',
            'POST',
            [],
            [],
            [],
            ['CONTENT_TYPE' => 'application/json'],
            $hbBody,
        );
        self::assertSame(200, $controller->watch($hbReq)->getStatusCode());
        self::assertCount(1, $watchers->activeWatchers(time()));

        // Beacon leave removes watcher immediately
        $leaveReq = Request::create(
            '/api/presence/watch',
            'POST',
            [],
            [],
            [],
            ['CONTENT_TYPE' => 'application/json'],
            (string) json_encode(['client_id' => 'tab-1', 'action' => 'leave']),
        );
        self::assertSame(200, $controller->watch($leaveReq)->getStatusCode());
        self::assertCount(0, $watchers->activeWatchers(time()));
    }

    public function testIncrementalRefreshSkipsUniversallyHiddenAuthorsAcrossSingleMultiNoneAndUnhide(): void
    {
        $now = (int) strtotime('2026-12-22T12:00:00+00:00');
        $iso = '2026-12-22T11:55:00+00:00';
        (new SyncStateStore($this->connection))->set('last_sync', (string) ($now - 300));
        $this->connection->executeStatement(
            'INSERT INTO projects (id, path_with_namespace, name, avatar_url) VALUES (1, ?, ?, NULL)',
            ['group/app', 'App'],
        );

        // Cached open MRs authored by User 1 (visible), User 3 (hidden by A only), User 4 (hidden by A & B)
        $this->seedCachedMr(801, 1, $iso);
        $this->seedCachedMr(803, 3, $iso);
        $this->seedCachedMr(804, 4, $iso);
        // Brand-new MR 805 authored by User 4 (universally hidden) & MR 806 authored by User 1 (visible)
        $this->client->mergeRequests['all'] = [
            $this->mr(805, $iso, 4),
            $this->mr(806, $iso, 1),
        ];

        $watchers = new ActiveWatcherStore($this->connection);

        // 1. Single watcher (Alice) hides User 3 and User 4 -> only User 1's MRs (806, 801) are enqueued & fetched.
        $watchers->heartbeat('tab-a', 1, 'user1', ['3', 'user4'], $now);
        $this->queue->requestCycle($now, 1, RefreshQueueStore::MODE_INCREMENTAL);
        self::assertTrue($this->worker->tick($now));
        self::assertSame([806, 801], $this->queue->orderedQueuedMrIds(1, $now));
        self::assertSame(2, $this->queue->totalCount());
        while ($this->queue->isActive()) {
            $this->worker->tick($now + 1);
        }
        // Zero GitLab sub-resource API calls spent on hidden authors' MRs (803, 804, 805).
        $doneEvents = array_filter(
            $this->hub->published,
            static fn (array $e): bool => $e['topic'] === 'refresh' && $e['data']['type'] === 'done',
        );
        $fetchedIids = array_column($doneEvents, 'data');
        self::assertSame([806, 801], array_column($fetchedIids, 'mr_id'));

        // 2. Multi-watcher intersection: Alice hides [3, 4], Bob hides [4] -> only User 4 skipped, User 3 refreshed.
        $watchers->heartbeat('tab-a', 1, 'user1', ['3', '4'], $now + 10);
        $watchers->heartbeat('tab-b', 2, 'user2', ['user4'], $now + 10);
        $this->queue->requestCycle($now + 10, null, RefreshQueueStore::MODE_INCREMENTAL);
        self::assertTrue($this->worker->tick($now + 10));
        $multiQueued = $this->queue->orderedQueuedMrIds(null, $now + 10);
        self::assertContains(801, $multiQueued);
        self::assertContains(803, $multiQueued);
        self::assertContains(806, $multiQueued);
        self::assertNotContains(804, $multiQueued);
        self::assertNotContains(805, $multiQueued);
        while ($this->queue->isActive()) {
            $this->worker->tick($now + 11);
        }

        // 3. No active watchers (all expired > 90s TTL) -> skip NONE (all 5 MRs refreshed).
        $afterTtl = $now + 10 + ActiveWatcherStore::TTL_SECONDS + 10;
        $this->queue->requestCycle($afterTtl, null, RefreshQueueStore::MODE_INCREMENTAL);
        self::assertTrue($this->worker->tick($afterTtl));
        $noWatcherQueued = $this->queue->orderedQueuedMrIds(null, $afterTtl);
        self::assertCount(5, $noWatcherQueued);
        self::assertContains(804, $noWatcherQueued);
        self::assertContains(805, $noWatcherQueued);
        while ($this->queue->isActive()) {
            $this->worker->tick($afterTtl + 1);
        }

        // 3b. No active watchers + explicit exclude_users on POST /api/refresh -> skips those authors.
        $withExcludeAt = $afterTtl + 10;
        $this->queue->requestCycle($withExcludeAt, null, RefreshQueueStore::MODE_INCREMENTAL, ['user4']);
        self::assertTrue($this->worker->tick($withExcludeAt));
        $excludedQueued = $this->queue->orderedQueuedMrIds(null, $withExcludeAt);
        self::assertNotContains(804, $excludedQueued);
        self::assertNotContains(805, $excludedQueued);
        self::assertContains(801, $excludedQueued);
        self::assertContains(803, $excludedQueued);
        while ($this->queue->isActive()) {
            $this->worker->tick($withExcludeAt + 1);
        }

        // 4. Unhiding behavior: Alice clears her hidden users -> next incremental immediately includes User 4's MRs.
        $unhideAt = $afterTtl + 20;
        $watchers->heartbeat('tab-a', 1, 'user1', [], $unhideAt);
        $this->queue->requestCycle($unhideAt, 1, RefreshQueueStore::MODE_INCREMENTAL);
        self::assertTrue($this->worker->tick($unhideAt));
        $unhiddenQueued = $this->queue->orderedQueuedMrIds(1, $unhideAt);
        self::assertContains(804, $unhiddenQueued);
        self::assertContains(805, $unhiddenQueued);
        while ($this->queue->isActive()) {
            $this->worker->tick($unhideAt + 1);
        }
    }

    protected function tearDown(): void
    {
        $this->connection->close();
    }

    private function createSynchronizer(): Synchronizer
    {
        return new Synchronizer(
            $this->client,
            new DbalMergeRequestRepository($this->connection),
            new DbalUserRepository($this->connection),
            new DbalProjectRepository($this->connection),
            new DbalApprovalRepository($this->connection),
            new DbalDiscussionRepository($this->connection),
            new DbalCommitRepository($this->connection),
            new DbalPipelineRepository($this->connection),
            new SyncStateStore($this->connection),
            $this->connection,
            $this->config,
        );
    }

    private function seedCachedMr(int $id, int $authorId, string $updated): void
    {
        $updatedEpoch = (int) strtotime($updated);
        $this->connection->executeStatement(
            'INSERT INTO users (id, name, username, avatar_url) VALUES (?, ?, ?, NULL)',
            [$authorId, 'User ' . $authorId, 'user' . $authorId],
        );
        $this->connection->executeStatement(
            'INSERT INTO merge_requests
                (id, iid, project_id, author_id, title, state, created_at, updated_at, web_url)
             VALUES (?, ?, 1, ?, ?, \'opened\', ?, ?, \'\')',
            [
                $id,
                $id,
                $authorId,
                'MR ' . $id,
                PortableTimestamp::toStorage($updatedEpoch),
                PortableTimestamp::toStorage($updatedEpoch),
            ],
        );
    }

    /**
     * @return array<string, mixed>
     */
    private function mr(int $id, string $updatedIso, int $authorId = 1): array
    {
        return [
            'id' => $id,
            'iid' => $id,
            'project_id' => 1,
            'title' => 'MR ' . $id,
            'description' => '',
            'author' => [
                'id' => $authorId,
                'name' => 'User ' . $authorId,
                'username' => 'user' . $authorId,
                'avatar_url' => null,
            ],
            'state' => 'opened',
            'draft' => false,
            'created_at' => $updatedIso,
            'updated_at' => $updatedIso,
            'merged_at' => null,
            'closed_at' => null,
            'web_url' => '',
            'merge_status' => 'can_be_merged',
            'has_conflicts' => false,
        ];
    }

    private function rowCount(string $sql): int
    {
        return (int) $this->value($sql);
    }

    /**
     * @param list<int|float|string|null> $params
     *
     * @return list<array<string, int|float|string|null>>
     */
    private function rows(string $sql, array $params = []): array
    {
        return DbRows::list($this->connection, $sql, $params);
    }

    /**
     * @param list<int|float|string|null> $params
     */
    private function value(string $sql, array $params = []): null|int|float|string
    {
        return DbRows::value($this->connection, $sql, $params);
    }
}
