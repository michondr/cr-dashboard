<?php

declare(strict_types=1);

namespace App\Tests\Integration;

use App\Config\AppConfig;
use App\Metrics\Buckets;
use App\Metrics\LeaderboardCalculator;
use App\Metrics\MetricCalculator;
use App\ReadModel\DbalDatasetRepository;
use App\Review\Infrastructure\Persistence\CronScheduleStore;
use App\Review\Infrastructure\Persistence\RefreshQueueStore;
use App\Shared\Infrastructure\Persistence\ConnectionFactory;
use App\Shared\Infrastructure\Persistence\PortableTimestamp;
use App\Shared\Infrastructure\Persistence\PostgresNotificationListener;
use App\Tests\Support\TestAppConfig;
use App\Tests\Support\TestSchema;
use Doctrine\DBAL\Connection;
use Doctrine\DBAL\ParameterType;
use PHPUnit\Framework\TestCase;

use function array_keys;
use function count;
use function is_array;
use function is_float;
use function is_int;
use function is_string;
use function microtime;

/**
 * Verifies the three PostgreSQL 17-native upgrades on a real database:
 *  1. SQL-native Leaderboard (`percentile_cont`, `FILTER`, `RANK()`, views)
 *     and Dashboard Graph metric aggregations with full parity against PHP.
 *  2. Atomic `FOR UPDATE SKIP LOCKED` concurrent dequeue + SQL 4-tier priority
 *     + stale-lock recovery.
 *  3. `LISTEN / NOTIFY` triggers (`cr_refresh_queue`, `cr_cron_schedules`) and
 *     automatic reconnect in {@see PostgresNotificationListener}.
 */
final class PostgresEnhancementsTest extends TestCase
{
    private const DAY = 86400;
    private const NOW = 1_766_400_000;

    private AppConfig $config;
    private Connection $connection;

    protected function setUp(): void
    {
        $this->config = TestAppConfig::create();
        TestSchema::migrate($this->config);
        $this->connection = (new ConnectionFactory($this->config))->create();
    }

    public function testSqlLeaderboardAndGraphMetricsMatchPhpExactlyIncludingPercentileContAndExcludeUsers(): void
    {
        $this->seedAnalyticsDataset();

        $datasetRepo = new DbalDatasetRepository($this->connection);
        $fullDataset = $datasetRepo->load();

        $leaderboard = new LeaderboardCalculator($this->connection);
        foreach ([LeaderboardCalculator::MODE_MEAN, LeaderboardCalculator::MODE_MEDIAN] as $mode) {
            foreach ([[], ['charlie'], ['3']] as $exclude) {
                $expected = $leaderboard->compute($fullDataset->excludingUsers($exclude), self::NOW, $mode);
                $actual = $leaderboard->computeFromDatabase(self::NOW, $mode, $exclude);

                self::assertSame($expected['mode'], $actual['mode']);
                self::assertSame($expected['window_days'], $actual['window_days']);
                self::assertSame($expected['generated_at'], $actual['generated_at']);

                $this->assertLeaderboardSectionMatches($expected['directional'], $actual['directional'], $mode);
                $this->assertLeaderboardSectionMatches($expected['neutral'], $actual['neutral'], $mode);
            }
        }

        // Explicitly verify even-sample median interpolation via PostgreSQL percentile_cont(0.5):
        // Alice has 4 time_to_review samples: [100, 300, 700, 10000] -> mean 2775.0, median (300+700)/2 = 500.0
        $medianBoard = $leaderboard->computeFromDatabase(self::NOW, LeaderboardCalculator::MODE_MEDIAN);
        $ttr = $this->findMetric($medianBoard['directional'], 'time_to_review');
        $aliceEntry = $this->findEntryByUserId($ttr, 1);
        self::assertEqualsWithDelta(500.0, $this->numericValue($aliceEntry['value'] ?? null), 1e-6);

        $meanBoard = $leaderboard->computeFromDatabase(self::NOW, LeaderboardCalculator::MODE_MEAN);
        $ttrMean = $this->findMetric($meanBoard['directional'], 'time_to_review');
        $aliceMean = $this->findEntryByUserId($ttrMean, 1);
        self::assertEqualsWithDelta(2775.0, $this->numericValue($aliceMean['value'] ?? null), 1e-6);

        // Verify all 10 Dashboard Graph time-series metrics match PHP MetricCalculator bit-for-bit
        $metrics = new MetricCalculator();
        foreach ([[], ['charlie']] as $exclude) {
            $expectedAll = $metrics->all($fullDataset->excludingUsers($exclude), Buckets::DAY, self::NOW);
            $actualAll = $metrics->allFromDatabase($this->connection, Buckets::DAY, self::NOW, $exclude);

            self::assertSame(array_keys($expectedAll), array_keys($actualAll));
            foreach ($expectedAll as $metricKey => $expectedResult) {
                $actualResult = $actualAll[$metricKey];
                self::assertSame($expectedResult->meanAndMedian, $actualResult->meanAndMedian, $metricKey);
                self::assertSame($expectedResult->unit, $actualResult->unit, $metricKey);
                self::assertSame(
                    array_keys($expectedResult->persons),
                    array_keys($actualResult->persons),
                    $metricKey . ' persons mismatch',
                );
                foreach ($expectedResult->persons as $uid => $expSeries) {
                    $actSeries = $actualResult->persons[$uid];
                    self::assertSame($expSeries->buckets, $actSeries->buckets, "$metricKey/$uid buckets");
                    $this->assertNumericSeriesMatches(
                        $expSeries->values,
                        $actSeries->values,
                        "$metricKey/$uid values",
                    );
                    if ($expectedResult->meanAndMedian) {
                        self::assertNotNull($expSeries->median);
                        self::assertNotNull($actSeries->median);
                        $this->assertNumericSeriesMatches(
                            $expSeries->median,
                            $actSeries->median,
                            "$metricKey/$uid median",
                        );
                    }
                }
            }
        }
    }

    public function testAtomicSkipLockedDequeuePreventsDoubleClaimsAndRecoversStaleLocks(): void
    {
        $now = self::NOW;
        $this->connection->executeStatement(
            "INSERT INTO projects (id, path_with_namespace, name) VALUES (1, 'group/app', 'App')",
        );
        $this->connection->executeStatement(
            "INSERT INTO users (id, name, username, mr_count) VALUES (1, 'Alice', 'alice', 5), (2, 'Bob', 'bob', 3)",
        );
        $this->insertMr(501, 2, 'opened', $now - 2000, $now - 500);
        $this->insertMr(502, 1, 'opened', $now - 3000, $now - 400);
        $this->insertMr(503, 2, 'opened', $now - 4000, $now - 300);

        $queueA = new RefreshQueueStore($this->connection);
        $queueA->beginCycle($now, 1);
        $queueA->enqueue(501, true, $now);  // Tier 1 (is_new)
        $queueA->enqueue(502, false, $now); // Tier 2 (Alice authored)
        $queueA->enqueue(503, false, $now); // Tier 3 (Needs review)

        // Open a second independent PostgreSQL connection simulating a second concurrent worker.
        $connB = (new ConnectionFactory($this->config))->create();
        $queueB = new RefreshQueueStore($connB);

        try {
            // Connection A starts a transaction and locks Tier-1 MR 501 with FOR UPDATE (uncommitted!).
            $this->connection->beginTransaction();
            $locked = $this->connection->fetchAssociative(
                "SELECT mr_id FROM refresh_queue WHERE mr_id = 501 FOR UPDATE",
            );
            self::assertNotFalse($locked);

            // While MR 501 is locked by Conn A, Conn B runs claimNextJob() with FOR UPDATE SKIP LOCKED:
            // it must NOT block and must immediately skip 501 and claim Tier-2 MR 502!
            $t0 = microtime(true);
            $claimedByB = $queueB->claimNextJob(1, $now);
            $elapsedMs = (microtime(true) - $t0) * 1000.0;

            self::assertNotNull($claimedByB);
            self::assertSame(502, $claimedByB['mr_id']);
            self::assertLessThan(2000.0, $elapsedMs, 'SKIP LOCKED must not block on locked row');
            self::assertSame('fetching', $connB->fetchOne('SELECT state FROM refresh_queue WHERE mr_id = 502'));

            // Commit Conn A's lock, then Conn A claims the remaining highest-priority job (501)
            $this->connection->commit();
            $claimedByA = $queueA->claimNextJob(1, $now);
            self::assertNotNull($claimedByA);
            self::assertSame(501, $claimedByA['mr_id']);
            self::assertTrue($claimedByA['is_new']);

            // Simulate worker B crashing mid-fetch: 502 stays `fetching` past STALE_LOCK_SECONDS (300s)
            $afterCrash = $now + RefreshQueueStore::STALE_LOCK_SECONDS + 10;
            $queueA->markDone(501);
            $queueA->markDone(503);

            // Next claim automatically reclaims orphaned lock 502 back to queued and claims it!
            $reclaimed = $queueA->claimNextJob(1, $afterCrash);
            self::assertNotNull($reclaimed);
            self::assertSame(502, $reclaimed['mr_id']);
        } finally {
            if ($this->connection->isTransactionActive()) {
                $this->connection->rollBack();
            }
            $connB->close();
        }
    }

    public function testListenNotifyTriggersWakeImmediatelyForRefreshQueueAndCronSchedules(): void
    {
        $listener = new PostgresNotificationListener($this->config);
        self::assertTrue($listener->isSupported());

        $listener->listen(PostgresNotificationListener::CHANNEL_REFRESH_QUEUE);
        $listener->listen(PostgresNotificationListener::CHANNEL_CRON_SCHEDULES);

        try {
            // 1. Requesting a refresh cycle writes sync_state.refresh_requested = '1' -> triggers cr_refresh_queue!
            $queue = new RefreshQueueStore($this->connection);
            $queue->requestCycle(self::NOW, 1, RefreshQueueStore::MODE_INCREMENTAL);

            $t0 = microtime(true);
            $note1 = $listener->wait(2000);
            $elapsed1 = (microtime(true) - $t0) * 1000.0;

            self::assertNotNull($note1);
            self::assertSame(PostgresNotificationListener::CHANNEL_REFRESH_QUEUE, $note1['channel']);
            self::assertSame('requested', $note1['payload']);
            self::assertLessThan(1000.0, $elapsed1);

            // 2. Inserting a row into refresh_queue triggers cr_refresh_queue with the MR ID payload!
            $queue->beginCycle(self::NOW, 1);
            $queue->enqueue(777, true, self::NOW);

            $note2 = $listener->wait(2000);
            self::assertNotNull($note2);
            self::assertSame(PostgresNotificationListener::CHANNEL_REFRESH_QUEUE, $note2['channel']);
            self::assertSame('777', $note2['payload']);

            // 3. Updating cron_schedules triggers cr_cron_schedules with the job_key payload!
            $schedules = new CronScheduleStore($this->connection);
            $schedules->save(CronScheduleStore::JOB_NIGHTLY_SYNC, '*/5 * * * *', true, self::NOW);

            $note3 = $listener->wait(2000);
            self::assertNotNull($note3);
            self::assertSame(PostgresNotificationListener::CHANNEL_CRON_SCHEDULES, $note3['channel']);
            self::assertSame(CronScheduleStore::JOB_NIGHTLY_SYNC, $note3['payload']);

            // 4. Reconnect resilience: after closing the LISTEN handle, the next wait() reconnects
            // and re-subscribes all registered channels automatically.
            $listener->close();
            // Trigger reconnect & re-subscribe cleanly with a 0ms poll before firing a new event.
            self::assertNull($listener->wait(0));
            $schedules->save(CronScheduleStore::JOB_RANK_USERS, '0 3 * * *', true, self::NOW + 1);
            $note4 = $listener->wait(2000);
            self::assertNotNull($note4);
            self::assertSame(PostgresNotificationListener::CHANNEL_CRON_SCHEDULES, $note4['channel']);
            self::assertSame(CronScheduleStore::JOB_RANK_USERS, $note4['payload']);
        } finally {
            $listener->close();
        }
    }

    protected function tearDown(): void
    {
        $this->connection->close();
    }

    private function seedAnalyticsDataset(): void
    {
        $now = self::NOW;
        $this->connection->executeStatement(
            "INSERT INTO projects (id, path_with_namespace, name) VALUES (1, 'group/app', 'App')",
        );
        $this->connection->executeStatement(
            "INSERT INTO users (id, name, username, avatar_url, mr_count) VALUES
             (1, 'Alice', 'alice', 'https://example.test/a.png', 10),
             (2, 'Bob', 'bob', NULL, 5),
             (3, 'Charlie', 'charlie', NULL, 2)",
        );

        // 5 recent MRs + 1 stale MR + 1 old merged MR (outside 30d window)
        $this->insertMr(1, 1, 'merged', $now - (5 * self::DAY), $now - (4 * self::DAY), $now - (4 * self::DAY));
        $this->insertMr(2, 1, 'merged', $now - (10 * self::DAY), $now - (9 * self::DAY), $now - (9 * self::DAY));
        $this->insertMr(3, 2, 'merged', $now - (15 * self::DAY), $now - (14 * self::DAY), $now - (14 * self::DAY));
        $this->insertMr(4, 2, 'opened', $now - (2 * self::DAY), $now - (1 * self::DAY));
        $this->insertMr(5, 3, 'opened', $now - (3 * self::DAY), $now - (2 * self::DAY));
        $this->insertMr(6, 2, 'opened', $now - (75 * self::DAY), $now - (70 * self::DAY)); // stale
        $this->insertMr(7, 2, 'merged', $now - (50 * self::DAY), $now - (45 * self::DAY), $now - (45 * self::DAY));

        // Approvals: Alice has 4 samples (100, 300, 700, 10000) -> tests even-count percentile_cont(0.5)!
        $this->insertApproval(2, 1, $now - (10 * self::DAY) + 100);
        $this->insertApproval(3, 1, $now - (15 * self::DAY) + 300);
        $this->insertApproval(5, 1, $now - (3 * self::DAY) + 700);
        $this->insertApproval(4, 1, $now - (2 * self::DAY) + 10000);
        $this->insertApproval(1, 2, $now - (5 * self::DAY) + 1000);
        // Second approval on MR 1 later by Charlie (should NOT win time_to_first_approve)
        $this->insertApproval(1, 3, $now - (5 * self::DAY) + 5000);

        // Discussions
        $this->insertDiscussion(3, 1, $now - (15 * self::DAY) + 400);
        $this->insertDiscussion(1, 2, $now - (5 * self::DAY) + 1500);
        $this->insertDiscussion(4, 3, $now - (2 * self::DAY) + 900);

        // Current & non-current commits (non-current must be ignored by v_mr_current_sizes!)
        $this->insertCommit(1, 'c1a', true, 100, 20);
        $this->insertCommit(1, 'c1old', false, 9999, 9999);
        $this->insertCommit(2, 'c2a', true, 40, 10);
        $this->insertCommit(3, 'c3a', true, 500, 50);
        $this->insertCommit(5, 'c5a', true, 80, 20);
    }

    private function insertMr(
        int $id,
        int $authorId,
        string $state,
        int $createdAt,
        int $updatedAt,
        null|int $mergedAt = null,
    ): void {
        $this->connection->executeStatement(
            "INSERT INTO merge_requests
                (id, iid, project_id, author_id, title, state, created_at, updated_at, merged_at, web_url)
             VALUES (?, ?, 1, ?, ?, ?, ?, ?, ?, '')",
            [
                $id,
                $id,
                $authorId,
                'MR ' . $id,
                $state,
                PortableTimestamp::toStorage($createdAt),
                PortableTimestamp::toStorage($updatedAt),
                PortableTimestamp::toNullableStorage($mergedAt),
            ],
        );
    }

    private function insertApproval(int $mrId, int $userId, int $createdAt): void
    {
        $this->connection->executeStatement(
            'INSERT INTO approvals (merge_request_id, user_id, created_at) VALUES (?, ?, ?)',
            [$mrId, $userId, PortableTimestamp::toStorage($createdAt)],
        );
    }

    private function insertDiscussion(int $mrId, int $userId, int $createdAt): void
    {
        $this->connection->executeStatement(
            'INSERT INTO discussions (merge_request_id, user_id, created_at, resolved) VALUES (?, ?, ?, TRUE)',
            [$mrId, $userId, PortableTimestamp::toStorage($createdAt)],
        );
    }

    private function insertCommit(int $mrId, string $sha, bool $current, int $additions, int $deletions): void
    {
        $this->connection->executeStatement(
            'INSERT INTO commits (merge_request_id, sha, current, additions, deletions)
             VALUES (?, ?, ?, ?, ?)',
            [$mrId, $sha, $current ? 1 : 0, $additions, $deletions],
            [
                ParameterType::INTEGER,
                ParameterType::STRING,
                ParameterType::BOOLEAN,
                ParameterType::INTEGER,
                ParameterType::INTEGER,
            ],
        );
    }

    /**
     * @param list<array<string, mixed>> $expected
     * @param list<array<string, mixed>> $actual
     */
    private function assertLeaderboardSectionMatches(array $expected, array $actual, string $mode): void
    {
        self::assertCount(count($expected), $actual);
        foreach ($expected as $i => $expCard) {
            $actCard = $actual[$i];
            $key = is_string($expCard['key'] ?? null) ? $expCard['key'] : '';
            self::assertSame($key, $actCard['key']);
            self::assertSame($expCard['direction'], $actCard['direction']);

            $expEntries = $expCard['entries'];
            $actEntries = $actCard['entries'];
            self::assertIsArray($expEntries);
            self::assertIsArray($actEntries);
            self::assertCount(count($expEntries), $actEntries, "$mode/$key entry count");

            foreach ($expEntries as $j => $expEntry) {
                $actEntry = $actEntries[$j];
                self::assertIsArray($expEntry);
                self::assertIsArray($actEntry);
                self::assertSame($expEntry['rank'], $actEntry['rank'], "$mode/$key#$j rank");
                self::assertSame($expEntry['user'], $actEntry['user'], "$mode/$key#$j user");
                self::assertEqualsWithDelta(
                    $this->numericValue($expEntry['value'] ?? null),
                    $this->numericValue($actEntry['value'] ?? null),
                    1e-6,
                    "$mode/$key#$j value",
                );
            }
        }
    }

    /**
     * @param list<int|float|null> $expected
     * @param list<int|float|null> $actual
     */
    private function assertNumericSeriesMatches(array $expected, array $actual, string $label): void
    {
        self::assertCount(count($expected), $actual, $label);
        foreach ($expected as $idx => $expVal) {
            $actVal = $actual[$idx];
            if ($expVal === null) {
                self::assertNull($actVal, "{$label}[{$idx}] expected null");
                continue;
            }
            self::assertTrue(is_int($actVal) || is_float($actVal), "{$label}[{$idx}] expected numeric");
            self::assertEqualsWithDelta((float) $expVal, (float) $actVal, 1e-6, "{$label}[{$idx}]");
        }
    }

    /**
     * @param list<array<string, mixed>> $metrics
     *
     * @return array<string, mixed>
     */
    private function findMetric(array $metrics, string $key): array
    {
        foreach ($metrics as $metric) {
            if (($metric['key'] ?? null) === $key) {
                return $metric;
            }
        }

        self::fail('Metric not found: ' . $key);
    }

    /**
     * @param array<string, mixed> $metric
     *
     * @return array<array-key, mixed>
     */
    private function findEntryByUserId(array $metric, int $userId): array
    {
        $entries = $metric['entries'] ?? [];
        self::assertIsArray($entries);
        foreach ($entries as $entry) {
            if (is_array($entry) && is_array($entry['user'] ?? null) && ($entry['user']['id'] ?? null) === $userId) {
                return $entry;
            }
        }

        self::fail("User $userId not found in metric");
    }

    private function numericValue(mixed $value): float
    {
        self::assertTrue(is_int($value) || is_float($value), 'Expected numeric metric value');

        return (float) $value;
    }
}
