<?php

declare(strict_types=1);

namespace App\Tests\Unit;

use App\Metrics\LeaderboardCalculator;
use App\ReadModel\Dataset;
use PHPUnit\Framework\TestCase;

use function array_column;
use function is_float;
use function is_int;

final class LeaderboardCalculatorTest extends TestCase
{
    private const DAY = 86400;
    private const NOW = 1_760_000_000;

    public function testComputesSevenDirectionalAndThreeNeutralMetricsWithCorrectRanking(): void
    {
        $dataset = $this->buildDataset();
        $calc = new LeaderboardCalculator();

        $meanBoard = $calc->compute($dataset, self::NOW, LeaderboardCalculator::MODE_MEAN);

        self::assertSame(30, $meanBoard['window_days']);
        self::assertSame('mean', $meanBoard['mode']);
        self::assertCount(7, $meanBoard['directional']);
        self::assertCount(3, $meanBoard['neutral']);

        self::assertSame(
            [
                'coverage',
                'time_to_review',
                'stale_count',
                'time_to_first_approve',
                'time_to_merge',
                'first_response_time',
                'merged_count',
            ],
            array_column($meanBoard['directional'], 'key'),
        );
        self::assertSame(
            ['approvals_given', 'discussions_started', 'mr_size'],
            array_column($meanBoard['neutral'], 'key'),
        );

        // Coverage % (higher is better): Alice reviewed 3/4 recent MRs (75%), Bob reviewed 1/4 (25%).
        $coverage = $this->findMetric($meanBoard['directional'], 'coverage');
        self::assertSame('higher', $coverage['direction']);
        self::assertSame(1, $this->entryUserId($coverage, 0));
        self::assertEqualsWithDelta(75.0, $this->entryValue($coverage, 0), 0.01);
        self::assertSame(2, $this->entryUserId($coverage, 1));
        self::assertEqualsWithDelta(25.0, $this->entryValue($coverage, 1), 0.01);

        // Stale MRs (lower is better): Alice has 0 stale (#1), Bob has 1 stale (#2).
        $stale = $this->findMetric($meanBoard['directional'], 'stale_count');
        self::assertSame('lower', $stale['direction']);
        self::assertSame(1, $this->entryUserId($stale, 0));
        self::assertSame(0, $this->entryValue($stale, 0));
        self::assertSame(2, $this->entryUserId($stale, 1));
        self::assertSame(1, $this->entryValue($stale, 1));

        // Merged MR count (higher is better, 30-day window excludes 45d old merge):
        // Alice has 2 recent merges, Bob has 1 recent merge.
        $merged = $this->findMetric($meanBoard['directional'], 'merged_count');
        self::assertSame('higher', $merged['direction']);
        self::assertSame(1, $this->entryUserId($merged, 0));
        self::assertSame(2, $this->entryValue($merged, 0));
        self::assertSame(2, $this->entryUserId($merged, 1));
        self::assertSame(1, $this->entryValue($merged, 1));

        // Time to review (lower is better):
        // Alice samples: [100, 100, 10000] => mean 3400, median 100.
        // Bob samples:   [1000]            => mean 1000, median 1000.
        // In MEAN mode Bob (#1: 1000s) beats Alice (#2: 3400s).
        $ttrMean = $this->findMetric($meanBoard['directional'], 'time_to_review');
        self::assertSame('lower', $ttrMean['direction']);
        self::assertSame(2, $this->entryUserId($ttrMean, 0));
        self::assertEqualsWithDelta(1000.0, $this->entryValue($ttrMean, 0), 0.01);
        self::assertSame(1, $this->entryUserId($ttrMean, 1));
        self::assertEqualsWithDelta(3400.0, $this->entryValue($ttrMean, 1), 0.01);

        // In MEDIAN mode Alice (#1: 100s) beats Bob (#2: 1000s)!
        $medianBoard = $calc->compute($dataset, self::NOW, LeaderboardCalculator::MODE_MEDIAN);
        self::assertSame('median', $medianBoard['mode']);
        $ttrMedian = $this->findMetric($medianBoard['directional'], 'time_to_review');
        self::assertSame(1, $this->entryUserId($ttrMedian, 0));
        self::assertEqualsWithDelta(100.0, $this->entryValue($ttrMedian, 0), 0.01);
        self::assertSame(2, $this->entryUserId($ttrMedian, 1));
        self::assertEqualsWithDelta(1000.0, $this->entryValue($ttrMedian, 1), 0.01);

        // Neutral metrics: approvals_given (Alice 3, Bob 1), discussions_started (Alice 1, Bob 1), mr_size
        $approvals = $this->findMetric($meanBoard['neutral'], 'approvals_given');
        self::assertSame('neutral', $approvals['direction']);
        self::assertSame(1, $this->entryUserId($approvals, 0));
        self::assertSame(3, $this->entryValue($approvals, 0));

        $discussions = $this->findMetric($meanBoard['neutral'], 'discussions_started');
        self::assertSame(1, $this->entryValue($discussions, 0));
        self::assertSame(1, $this->entryValue($discussions, 1));
        // Equal values share rank #1
        self::assertSame(1, $this->entryRank($discussions, 0));
        self::assertSame(1, $this->entryRank($discussions, 1));

        $mrSize = $this->findMetric($meanBoard['neutral'], 'mr_size');
        self::assertTrue($mrSize['supports_mean_median']);
    }

    private function buildDataset(): Dataset
    {
        return new Dataset(
            users: [
                ['id' => 1, 'name' => 'Alice', 'username' => 'alice', 'avatar_url' => null, 'mr_count' => 10],
                ['id' => 2, 'name' => 'Bob', 'username' => 'bob', 'avatar_url' => null, 'mr_count' => 5],
            ],
            mrs: [
                // 4 recent MRs (within 30 days)
                [
                    'id' => 1,
                    'author_id' => 1,
                    'state' => 'merged',
                    'created_at' => self::NOW - (5 * self::DAY),
                    'merged_at' => self::NOW - (4 * self::DAY),
                ],
                [
                    'id' => 2,
                    'author_id' => 1,
                    'state' => 'merged',
                    'created_at' => self::NOW - (10 * self::DAY),
                    'merged_at' => self::NOW - (9 * self::DAY),
                ],
                [
                    'id' => 3,
                    'author_id' => 2,
                    'state' => 'merged',
                    'created_at' => self::NOW - (15 * self::DAY),
                    'merged_at' => self::NOW - (14 * self::DAY),
                ],
                [
                    'id' => 4,
                    'author_id' => 2,
                    'state' => 'opened',
                    'created_at' => self::NOW - (2 * self::DAY),
                    'merged_at' => null,
                ],
                // 1 stale open MR (75 days old) authored by Bob
                [
                    'id' => 5,
                    'author_id' => 2,
                    'state' => 'opened',
                    'created_at' => self::NOW - (75 * self::DAY),
                    'merged_at' => null,
                ],
                // 1 old merged MR (45 days ago -> outside 30-day window)
                [
                    'id' => 6,
                    'author_id' => 2,
                    'state' => 'merged',
                    'created_at' => self::NOW - (50 * self::DAY),
                    'merged_at' => self::NOW - (45 * self::DAY),
                ],
            ],
            approvals: [
                // Alice reviews MR 2 (+100s), MR 3 (+100s), MR 4 (+10000s)
                ['merge_request_id' => 2, 'user_id' => 1, 'created_at' => self::NOW - (10 * self::DAY) + 100],
                ['merge_request_id' => 3, 'user_id' => 1, 'created_at' => self::NOW - (15 * self::DAY) + 100],
                ['merge_request_id' => 4, 'user_id' => 1, 'created_at' => self::NOW - (2 * self::DAY) + 10000],
                // Bob reviews MR 1 (+1000s)
                ['merge_request_id' => 1, 'user_id' => 2, 'created_at' => self::NOW - (5 * self::DAY) + 1000],
            ],
            discussions: [
                [
                    'merge_request_id' => 3,
                    'user_id' => 1,
                    'created_at' => self::NOW - (15 * self::DAY) + 200,
                    'resolved' => 1,
                ],
                [
                    'merge_request_id' => 1,
                    'user_id' => 2,
                    'created_at' => self::NOW - (5 * self::DAY) + 1500,
                    'resolved' => 1,
                ],
            ],
            commits: [
                ['merge_request_id' => 1, 'sha' => 'a1', 'current' => 1, 'additions' => 100, 'deletions' => 20],
                ['merge_request_id' => 2, 'sha' => 'a2', 'current' => 1, 'additions' => 40, 'deletions' => 10],
                ['merge_request_id' => 3, 'sha' => 'b1', 'current' => 1, 'additions' => 500, 'deletions' => 50],
            ],
            pipelines: [],
            jobs: [],
        );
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
     */
    private function entryUserId(array $metric, int $index): int
    {
        $entries = $metric['entries'] ?? [];
        self::assertIsArray($entries);
        $entry = $entries[$index] ?? null;
        self::assertIsArray($entry);
        $user = $entry['user'] ?? null;
        self::assertIsArray($user);
        self::assertIsInt($user['id']);

        return $user['id'];
    }

    /**
     * @param array<string, mixed> $metric
     */
    private function entryValue(array $metric, int $index): float|int
    {
        $entries = $metric['entries'] ?? [];
        self::assertIsArray($entries);
        $entry = $entries[$index] ?? null;
        self::assertIsArray($entry);
        $val = $entry['value'] ?? null;
        self::assertTrue(is_int($val) || is_float($val));

        return $val;
    }

    /**
     * @param array<string, mixed> $metric
     */
    private function entryRank(array $metric, int $index): int
    {
        $entries = $metric['entries'] ?? [];
        self::assertIsArray($entries);
        $entry = $entries[$index] ?? null;
        self::assertIsArray($entry);
        self::assertIsInt($entry['rank']);

        return $entry['rank'];
    }
}
