<?php

declare(strict_types=1);

namespace App\Metrics;

use App\Config\AppConfig;
use App\ReadModel\Dataset;
use App\Shared\Infrastructure\Persistence\DbRows;
use App\Shared\Infrastructure\Persistence\PortableTimestamp;
use Doctrine\DBAL\Connection;

use function array_fill;
use function array_key_exists;
use function array_map;
use function array_values;
use function count;
use function json_encode;
use function ksort;
use function min;
use function strtolower;
use function trim;
use function usort;

/**
 * Pure, deterministic metric computation over a {@see Dataset}. Every value in
 * the dashboard is derived from current state plus event timestamps; no
 * historical snapshots are stored.
 */
final class MetricCalculator
{
    /**
     * Computes all 10 dashboard time-series metrics directly in PostgreSQL
     * using `jsonb_to_recordset` bucket axes, `AVG()`, `percentile_cont(0.5)`,
     * `FILTER (WHERE ...)`, `DISTINCT ON`, `v_mr_current_sizes`, and SQL-level
     * `?exclude_users` filtering.
     *
     * @param list<string> $excludeUsers
     *
     * @return array<string, MetricResult>
     */
    public function allFromDatabase(
        Connection $connection,
        string $granularity,
        int $now,
        array $excludeUsers = [],
    ): array {
        $axis = Buckets::axis($now, $granularity, AppConfig::WINDOW_DAYS);
        $axisCount = count($axis);
        $keys = array_map(static fn (array $bucket): string => $bucket['key'], $axis);
        $ends = $this->bucketEnds($axis);

        $axisPayload = [];
        foreach ($axis as $idx => $bucket) {
            $axisPayload[] = [
                'idx' => $idx,
                'start_ts' => PortableTimestamp::toStorage($bucket['start']),
                'end_ts' => PortableTimestamp::toStorage($ends[$idx]),
            ];
        }

        $excludeTokens = [];
        foreach ($excludeUsers as $raw) {
            $token = strtolower(trim($raw));
            if ($token !== '') {
                $excludeTokens[] = $token;
            }
        }

        $baseParams = [
            'exclude_json' => json_encode($excludeTokens) ?: '[]',
            'axis_json' => json_encode($axisPayload) ?: '[]',
        ];

        $meanMedian = $this->queryMeanMedianMetricsFromDb($connection, $baseParams, $keys, $axisCount, $granularity);
        $counts = $this->queryCountMetricsFromDb($connection, $baseParams, $keys, $axisCount, $granularity);
        $coverage = $this->queryCoverageFromDb($connection, $baseParams, $keys, $axisCount, $granularity);

        return [
            'coverage' => $coverage,
            'time_to_review' => $meanMedian['time_to_review'],
            'stale_count' => $counts['stale_count'],
            'approvals_given' => $counts['approvals_given'],
            'time_to_first_approve' => $meanMedian['time_to_first_approve'],
            'time_to_merge' => $meanMedian['time_to_merge'],
            'first_response_time' => $meanMedian['first_response_time'],
            'mr_size' => $meanMedian['mr_size'],
            'merged_count' => $counts['merged_count'],
            'discussions_started' => $counts['discussions_started'],
        ];
    }

    /**
     * @return array<string, MetricResult>
     */
    public function all(Dataset $data, string $granularity, int $now): array
    {
        return [
            'coverage' => $this->coverage($data, $granularity, $now),
            'time_to_review' => $this->timeToReview($data, $granularity, $now),
            'stale_count' => $this->staleCount($data, $granularity, $now),
            'approvals_given' => $this->approvalsGiven($data, $granularity, $now),
            'time_to_first_approve' => $this->timeToFirstApprove($data, $granularity, $now),
            'time_to_merge' => $this->timeToMerge($data, $granularity, $now),
            'first_response_time' => $this->firstResponseTime($data, $granularity, $now),
            'mr_size' => $this->mrSize($data, $granularity, $now),
            'merged_count' => $this->mergedCount($data, $granularity, $now),
            'discussions_started' => $this->discussionsStarted($data, $granularity, $now),
        ];
    }

    /**
     * Metric 1 - time to first approve, owned by the first approver, bucketed
     * by the approval date.
     */
    public function timeToFirstApprove(Dataset $data, string $granularity, int $now): MetricResult
    {
        $axis = Buckets::axis($now, $granularity, AppConfig::WINDOW_DAYS);
        $samples = [];

        foreach ($data->mrs as $mr) {
            $mrId = (int) $mr['id'];
            $createdAt = (int) $mr['created_at'];
            $approvals = $this->approvalsForMr($data, $mrId);
            if ($approvals === []) {
                continue;
            }

            usort($approvals, static fn (array $a, array $b): int => $a['created_at'] <=> $b['created_at']);
            $first = $approvals[0];
            $samples[$first['user_id']][] = [$first['created_at'], $first['created_at'] - $createdAt];
        }

        return $this->meanMedianResult($axis, 'seconds', $samples, $granularity);
    }

    /**
     * Metric 3 - time to review, per reviewer, from MR creation to the
     * reviewer's first activity (approval or discussion thread).
     */
    public function timeToReview(Dataset $data, string $granularity, int $now): MetricResult
    {
        $axis = Buckets::axis($now, $granularity, AppConfig::WINDOW_DAYS);
        $samples = [];

        foreach ($data->mrs as $mr) {
            $mrId = (int) $mr['id'];
            $createdAt = (int) $mr['created_at'];
            $activities = [];

            foreach ($this->approvalsForMr($data, $mrId) as $approval) {
                $activities = $this->earliest($activities, $approval['user_id'], $approval['created_at']);
            }
            foreach ($this->discussionsForMr($data, $mrId) as $discussion) {
                $activities = $this->earliest($activities, $discussion['user_id'], $discussion['created_at']);
            }

            foreach ($activities as $userId => $activityAt) {
                $samples[$userId][] = [$activityAt, $activityAt - $createdAt];
            }
        }

        return $this->meanMedianResult($axis, 'seconds', $samples, $granularity);
    }

    /**
     * Metric 4 - coverage percent, the share of MRs opened in the rolling
     * 30-day window that the person reviewed (at any time).
     */
    public function coverage(Dataset $data, string $granularity, int $now): MetricResult
    {
        $axis = Buckets::axis($now, $granularity, AppConfig::WINDOW_DAYS);
        $windowSeconds = AppConfig::COVERAGE_WINDOW_DAYS * 86400;
        $reviewedByMr = $this->reviewedMrIdsByUser($data);
        $valuesByUser = [];

        foreach ($axis as $bucket) {
            $windowStart = $bucket['start'] - $windowSeconds;
            $windowEnd = $bucket['start'];
            $openedIds = [];

            foreach ($data->mrs as $mr) {
                $created = (int) $mr['created_at'];
                if ($created > $windowStart && $created <= $windowEnd) {
                    $openedIds[] = (int) $mr['id'];
                }
            }

            $openedCount = count($openedIds);
            foreach ($this->userIds($data) as $userId) {
                if ($openedCount === 0) {
                    $valuesByUser[$userId][$bucket['key']] = null;
                    continue;
                }

                $reviewedCount = 0;
                foreach ($openedIds as $openedId) {
                    if (array_key_exists($openedId, $reviewedByMr[$userId] ?? [])) {
                        $reviewedCount++;
                    }
                }

                $valuesByUser[$userId][$bucket['key']] = ($reviewedCount / $openedCount) * 100;
            }
        }

        return $this->snapshotResult($axis, 'percent', $valuesByUser, $granularity, true);
    }

    /**
     * Metric 5 - stale MR count per author: MRs open on the plotted day and
     * older than the 60-day stale threshold.
     */
    public function staleCount(Dataset $data, string $granularity, int $now): MetricResult
    {
        $axis = Buckets::axis($now, $granularity, AppConfig::WINDOW_DAYS);
        $staleSeconds = AppConfig::STALE_DAYS * 86400;
        $valuesByUser = [];

        foreach ($axis as $bucket) {
            $threshold = $bucket['start'] - $staleSeconds;

            foreach ($data->mrs as $mr) {
                if ((string) $mr['state'] !== 'opened') {
                    continue;
                }

                $created = (int) $mr['created_at'];
                if ($created >= $bucket['start'] || $created >= $threshold) {
                    continue;
                }

                $userId = (int) $mr['author_id'];
                $valuesByUser[$userId][$bucket['key']] = ($valuesByUser[$userId][$bucket['key']] ?? 0) + 1;
            }
        }

        return $this->snapshotResult($axis, 'count', $this->fillZeroGaps($valuesByUser, $axis), $granularity);
    }

    /**
     * Metric 6 - time to merge per author, bucketed by the merge date.
     */
    public function timeToMerge(Dataset $data, string $granularity, int $now): MetricResult
    {
        $axis = Buckets::axis($now, $granularity, AppConfig::WINDOW_DAYS);
        $samples = [];

        foreach ($data->mrs as $mr) {
            if ((string) $mr['state'] !== 'merged') {
                continue;
            }

            $mergedAt = $mr['merged_at'];
            if ($mergedAt === null) {
                continue;
            }

            $samples[(int) $mr['author_id']][] = [(int) $mergedAt, (int) $mergedAt - (int) $mr['created_at']];
        }

        return $this->meanMedianResult($axis, 'seconds', $samples, $granularity);
    }

    /**
     * Metric 8 - MR size per author: sum of additions + deletions over the MR's
     * current commits, bucketed by the MR creation date.
     */
    public function mrSize(Dataset $data, string $granularity, int $now): MetricResult
    {
        $axis = Buckets::axis($now, $granularity, AppConfig::WINDOW_DAYS);
        $samples = [];

        foreach ($data->mrs as $mr) {
            $mrId = (int) $mr['id'];
            $commits = $this->currentCommitsForMr($data, $mrId);
            if ($commits === []) {
                continue;
            }

            $size = 0;
            foreach ($commits as $commit) {
                $size += $commit['additions'] + $commit['deletions'];
            }

            $samples[(int) $mr['author_id']][] = [(int) $mr['created_at'], $size];
        }

        return $this->meanMedianResult($axis, 'lines', $samples, $granularity);
    }

    /**
     * Metric 9 - approvals given per person, bucketed by the approval date.
     */
    public function approvalsGiven(Dataset $data, string $granularity, int $now): MetricResult
    {
        $axis = Buckets::axis($now, $granularity, AppConfig::WINDOW_DAYS);
        $timestampsByUser = [];

        foreach ($data->approvals as $approval) {
            $timestampsByUser[(int) $approval['user_id']][] = (int) $approval['created_at'];
        }

        $windowSeconds = AppConfig::ROLLING_WINDOW_DAYS * 86400;
        /** @var array<string, Series> $persons */
        $persons = [];
        foreach ($timestampsByUser as $userId => $timestamps) {
            $series = Aggregator::rollingCounts($axis, $timestamps, $windowSeconds);
            if (!$this->hasData($series)) {
                continue;
            }

            $persons[(string) $userId] = $series;
        }
        ksort($persons);

        return new MetricResult($granularity, 'count', false, $persons);
    }

    /**
     * Metric 10 - first response time per person: MR creation to the person's
     * first discussion thread, bucketed by the discussion date.
     */
    public function firstResponseTime(Dataset $data, string $granularity, int $now): MetricResult
    {
        $axis = Buckets::axis($now, $granularity, AppConfig::WINDOW_DAYS);
        $samples = [];

        foreach ($data->mrs as $mr) {
            $mrId = (int) $mr['id'];
            $createdAt = (int) $mr['created_at'];
            $activities = [];

            foreach ($this->discussionsForMr($data, $mrId) as $discussion) {
                $activities = $this->earliest($activities, $discussion['user_id'], $discussion['created_at']);
            }

            foreach ($activities as $userId => $activityAt) {
                $samples[$userId][] = [$activityAt, $activityAt - $createdAt];
            }
        }

        return $this->meanMedianResult($axis, 'seconds', $samples, $granularity);
    }

    /**
     * Metric 11 - merged MR count per author: MRs merged in the rolling 30-day
     * window ending at the plotted day.
     */
    public function mergedCount(Dataset $data, string $granularity, int $now): MetricResult
    {
        $axis = Buckets::axis($now, $granularity, AppConfig::WINDOW_DAYS);
        $windowSeconds = AppConfig::MERGED_WINDOW_DAYS * 86400;
        $valuesByUser = [];

        foreach ($axis as $bucket) {
            $windowStart = $bucket['start'] - $windowSeconds;

            foreach ($data->mrs as $mr) {
                if ((string) $mr['state'] !== 'merged') {
                    continue;
                }

                $mergedAt = $mr['merged_at'];
                if ($mergedAt === null) {
                    continue;
                }

                $merged = (int) $mergedAt;
                if ($merged <= $windowStart || $merged > $bucket['start']) {
                    continue;
                }

                $userId = (int) $mr['author_id'];
                $valuesByUser[$userId][$bucket['key']] = ($valuesByUser[$userId][$bucket['key']] ?? 0) + 1;
            }
        }

        return $this->snapshotResult($axis, 'count', $this->fillZeroGaps($valuesByUser, $axis), $granularity);
    }

    /**
     * Metric 13 - discussions started per person, bucketed by the discussion
     * date. The written-feedback complement to approvals given: it measures
     * review depth, not just one-click approvals.
     */
    public function discussionsStarted(Dataset $data, string $granularity, int $now): MetricResult
    {
        $axis = Buckets::axis($now, $granularity, AppConfig::WINDOW_DAYS);
        $timestampsByUser = [];

        foreach ($data->discussions as $discussion) {
            $timestampsByUser[(int) $discussion['user_id']][] = (int) $discussion['created_at'];
        }

        $windowSeconds = AppConfig::ROLLING_WINDOW_DAYS * 86400;
        /** @var array<string, Series> $persons */
        $persons = [];
        foreach ($timestampsByUser as $userId => $timestamps) {
            $series = Aggregator::rollingCounts($axis, $timestamps, $windowSeconds);
            if (!$this->hasData($series)) {
                continue;
            }

            $persons[(string) $userId] = $series;
        }
        ksort($persons);

        return new MetricResult($granularity, 'count', false, $persons);
    }

    /**
     * @param array<int, int> $activities
     *
     * @return array<int, int>
     */
    private function earliest(array $activities, int $userId, int $timestamp): array
    {
        if (!array_key_exists($userId, $activities)) {
            $activities[$userId] = $timestamp;
        } else {
            $activities[$userId] = min($activities[$userId], $timestamp);
        }

        return $activities;
    }

    /**
     * Each bucket's point aggregates the person's samples from the trailing
     * ROLLING_WINDOW_DAYS window, so the lines read as continuous trends
     * instead of isolated spikes on the days events happened.
     *
     * @param list<array{key: string, start: int}> $axis
     * @param array<int, list<array{0: int, 1: int|float}>> $samplesByUser
     */
    private function meanMedianResult(
        array $axis,
        string $unit,
        array $samplesByUser,
        string $granularity,
    ): MetricResult {
        $windowSeconds = AppConfig::ROLLING_WINDOW_DAYS * 86400;
        /** @var array<string, Series> $persons */
        $persons = [];
        foreach ($samplesByUser as $userId => $samples) {
            $series = Aggregator::rollingMeanMedian($axis, $samples, $windowSeconds);
            if (!$this->hasData($series)) {
                continue;
            }

            $persons[(string) $userId] = $series;
        }
        ksort($persons);

        return new MetricResult($granularity, $unit, true, $persons);
    }

    /**
     * @param list<array{key: string, start: int}> $axis
     * @param array<int, array<string, int|float|null>> $valuesByUser
     */
    private function snapshotResult(
        array $axis,
        string $unit,
        array $valuesByUser,
        string $granularity,
        bool $includeZeros = false,
    ): MetricResult {
        /** @var array<string, Series> $persons */
        $persons = [];
        foreach ($valuesByUser as $userId => $byKey) {
            $series = Aggregator::values($axis, $byKey);
            if (!$this->hasData($series, $includeZeros)) {
                continue;
            }

            $persons[(string) $userId] = $series;
        }
        ksort($persons);

        return new MetricResult($granularity, $unit, false, $persons);
    }

    /**
     * @param array<int, array<string, int|float|null>> $valuesByUser
     * @param list<array{key: string, start: int}> $axis
     *
     * @return array<int, array<string, int|float|null>>
     */
    private function fillZeroGaps(array $valuesByUser, array $axis): array
    {
        foreach ($valuesByUser as $userId => $byKey) {
            foreach ($axis as $bucket) {
                $valuesByUser[$userId][$bucket['key']] = $byKey[$bucket['key']] ?? 0;
            }
        }

        return $valuesByUser;
    }

    private function hasData(Series $series, bool $includeZeros = false): bool
    {
        foreach ($series->values as $value) {
            if ($value === null) {
                continue;
            }

            if ($includeZeros || (float) $value !== 0.0) {
                return true;
            }
        }

        return false;
    }

    /**
     * @return list<int>
     */
    private function userIds(Dataset $data): array
    {
        $ids = [];
        foreach ($data->users as $user) {
            $ids[] = (int) $user['id'];
        }

        return $ids;
    }

    /**
     * @return array<int, array<int, true>>
     */
    private function reviewedMrIdsByUser(Dataset $data): array
    {
        $result = [];
        foreach ($data->approvals as $approval) {
            $result[(int) $approval['user_id']][(int) $approval['merge_request_id']] = true;
        }
        foreach ($data->discussions as $discussion) {
            $result[(int) $discussion['user_id']][(int) $discussion['merge_request_id']] = true;
        }

        return $result;
    }

    /**
     * @return list<array{user_id: int, created_at: int}>
     */
    private function approvalsForMr(Dataset $data, int $mrId): array
    {
        $result = [];
        foreach ($data->approvals as $approval) {
            if ((int) $approval['merge_request_id'] !== $mrId) {
                continue;
            }

            $result[] = [
                'user_id' => (int) $approval['user_id'],
                'created_at' => (int) $approval['created_at'],
            ];
        }

        return $result;
    }

    /**
     * @return list<array{user_id: int, created_at: int}>
     */
    private function discussionsForMr(Dataset $data, int $mrId): array
    {
        $result = [];
        foreach ($data->discussions as $discussion) {
            if ((int) $discussion['merge_request_id'] !== $mrId) {
                continue;
            }

            $result[] = [
                'user_id' => (int) $discussion['user_id'],
                'created_at' => (int) $discussion['created_at'],
            ];
        }

        return $result;
    }

    /**
     * @return list<array{additions: int, deletions: int}>
     */
    private function currentCommitsForMr(Dataset $data, int $mrId): array
    {
        $result = [];
        foreach ($data->commits as $commit) {
            if ((int) $commit['merge_request_id'] !== $mrId) {
                continue;
            }

            if ((int) $commit['current'] !== 1) {
                continue;
            }

            $result[] = [
                'additions' => (int) $commit['additions'],
                'deletions' => (int) $commit['deletions'],
            ];
        }

        return $result;
    }

    private function excludedFilterCteSql(): string
    {
        return <<<'SQL'
            WITH exclude_tokens AS (
                SELECT LOWER(TRIM(val)) AS tok
                FROM jsonb_array_elements_text(CAST(:exclude_json AS JSONB)) AS e(val)
                WHERE TRIM(val) <> ''
            ),
            excluded_users AS (
                SELECT u.id
                FROM users u
                WHERE EXISTS (
                    SELECT 1
                    FROM exclude_tokens et
                    WHERE et.tok = CAST(u.id AS TEXT)
                       OR (COALESCE(u.username, '') <> '' AND et.tok = LOWER(TRIM(u.username)))
                )
                UNION
                SELECT CAST(et.tok AS INTEGER) AS id
                FROM exclude_tokens et
                WHERE et.tok ~ '^[0-9]+$'
                  AND CAST(et.tok AS BIGINT) > 0
                  AND CAST(et.tok AS BIGINT) <= 2147483647
            ),
            kept_users AS (
                SELECT u.id
                FROM users u
                WHERE NOT EXISTS (SELECT 1 FROM excluded_users eu WHERE eu.id = u.id)
            ),
            kept_mrs AS (
                SELECT m.id, m.author_id, m.state, m.created_at, m.merged_at
                FROM merge_requests m
                WHERE NOT EXISTS (SELECT 1 FROM excluded_users eu WHERE eu.id = m.author_id)
            ),
            kept_approvals AS (
                SELECT a.merge_request_id, a.user_id, a.created_at
                FROM approvals a
                JOIN kept_mrs m ON m.id = a.merge_request_id
                WHERE NOT EXISTS (SELECT 1 FROM excluded_users eu WHERE eu.id = a.user_id)
            ),
            kept_discussions AS (
                SELECT d.merge_request_id, d.user_id, d.created_at
                FROM discussions d
                JOIN kept_mrs m ON m.id = d.merge_request_id
                WHERE NOT EXISTS (SELECT 1 FROM excluded_users eu WHERE eu.id = d.user_id)
            ),
            buckets AS (
                SELECT idx, start_ts, end_ts
                FROM jsonb_to_recordset(CAST(:axis_json AS JSONB)) AS b(
                    idx INTEGER,
                    start_ts TIMESTAMP,
                    end_ts TIMESTAMP
                )
            )
            SQL;
    }

    /**
     * @param array{exclude_json: string, axis_json: string} $baseParams
     * @param list<string> $keys
     *
     * @return array<string, MetricResult>
     */
    private function queryMeanMedianMetricsFromDb(
        Connection $connection,
        array $baseParams,
        array $keys,
        int $axisCount,
        string $granularity,
    ): array {
        $sql = $this->excludedFilterCteSql() . <<<'SQL'
            ,
            first_approvals AS (
                SELECT DISTINCT ON (ka.merge_request_id)
                    ka.merge_request_id,
                    ka.user_id,
                    ka.created_at
                FROM kept_approvals ka
                ORDER BY ka.merge_request_id, ka.created_at ASC
            ),
            first_reviews AS (
                SELECT
                    ev.merge_request_id,
                    ev.user_id,
                    MIN(ev.created_at) AS first_at
                FROM (
                    SELECT merge_request_id, user_id, created_at FROM kept_approvals
                    UNION ALL
                    SELECT merge_request_id, user_id, created_at FROM kept_discussions
                ) ev
                GROUP BY ev.merge_request_id, ev.user_id
            ),
            first_discussions AS (
                SELECT
                    kd.merge_request_id,
                    kd.user_id,
                    MIN(kd.created_at) AS first_at
                FROM kept_discussions kd
                GROUP BY kd.merge_request_id, kd.user_id
            ),
            samples AS (
                SELECT
                    'time_to_first_approve'::text AS metric_key,
                    fa.user_id,
                    fa.created_at AS event_ts,
                    EXTRACT(EPOCH FROM (fa.created_at - m.created_at))::double precision AS val
                FROM first_approvals fa
                JOIN kept_mrs m ON m.id = fa.merge_request_id
                UNION ALL
                SELECT
                    'time_to_review'::text AS metric_key,
                    fr.user_id,
                    fr.first_at AS event_ts,
                    EXTRACT(EPOCH FROM (fr.first_at - m.created_at))::double precision AS val
                FROM first_reviews fr
                JOIN kept_mrs m ON m.id = fr.merge_request_id
                UNION ALL
                SELECT
                    'time_to_merge'::text AS metric_key,
                    m.author_id AS user_id,
                    m.merged_at AS event_ts,
                    EXTRACT(EPOCH FROM (m.merged_at - m.created_at))::double precision AS val
                FROM kept_mrs m
                WHERE m.state = 'merged' AND m.merged_at IS NOT NULL
                UNION ALL
                SELECT
                    'mr_size'::text AS metric_key,
                    m.author_id AS user_id,
                    m.created_at AS event_ts,
                    sz.line_count AS val
                FROM kept_mrs m
                JOIN v_mr_current_sizes sz ON sz.merge_request_id = m.id
                UNION ALL
                SELECT
                    'first_response_time'::text AS metric_key,
                    fd.user_id,
                    fd.first_at AS event_ts,
                    EXTRACT(EPOCH FROM (fd.first_at - m.created_at))::double precision AS val
                FROM first_discussions fd
                JOIN kept_mrs m ON m.id = fd.merge_request_id
            )
            SELECT
                s.metric_key,
                s.user_id,
                b.idx,
                AVG(s.val)::double precision AS mean_val,
                percentile_cont(0.5) WITHIN GROUP (ORDER BY s.val)::double precision AS median_val
            FROM samples s
            JOIN buckets b
                ON s.event_ts > (b.end_ts - (CAST(:rolling_seconds AS BIGINT) * INTERVAL '1 second'))
               AND s.event_ts <= b.end_ts
            GROUP BY s.metric_key, s.user_id, b.idx
            ORDER BY s.metric_key, s.user_id, b.idx
            SQL;

        $params = $baseParams;
        $params['rolling_seconds'] = AppConfig::ROLLING_WINDOW_DAYS * 86400;
        $rows = DbRows::list($connection, $sql, $params);

        $units = [
            'time_to_first_approve' => 'seconds',
            'time_to_review' => 'seconds',
            'time_to_merge' => 'seconds',
            'mr_size' => 'lines',
            'first_response_time' => 'seconds',
        ];

        /** @var array<string, array<string, list<float|null>>> $meanByMetric */
        $meanByMetric = [];
        /** @var array<string, array<string, list<float|null>>> $medianByMetric */
        $medianByMetric = [];
        foreach ($rows as $row) {
            $metric = (string) $row['metric_key'];
            $uid = (string) ((int) $row['user_id']);
            $idx = (int) $row['idx'];
            if (!array_key_exists($metric, $meanByMetric)) {
                $meanByMetric[$metric] = [];
                $medianByMetric[$metric] = [];
            }
            if (!array_key_exists($uid, $meanByMetric[$metric])) {
                $meanByMetric[$metric][$uid] = array_fill(0, $axisCount, null);
                $medianByMetric[$metric][$uid] = array_fill(0, $axisCount, null);
            }
            $meanByMetric[$metric][$uid][$idx] = (float) $row['mean_val'];
            $medianByMetric[$metric][$uid][$idx] = (float) $row['median_val'];
        }

        $results = [];
        foreach ($units as $metricKey => $unit) {
            /** @var array<string, Series> $persons */
            $persons = [];
            foreach ($meanByMetric[$metricKey] ?? [] as $uid => $meanValues) {
                $medianValues = array_key_exists($uid, $medianByMetric[$metricKey] ?? [])
                    ? array_values($medianByMetric[$metricKey][$uid])
                    : array_fill(0, $axisCount, null);
                $series = new Series($keys, array_values($meanValues), $medianValues);
                if (!$this->hasData($series)) {
                    continue;
                }
                $persons[$uid] = $series;
            }
            ksort($persons);
            $results[$metricKey] = new MetricResult($granularity, $unit, true, $persons);
        }

        return $results;
    }

    /**
     * @param array{exclude_json: string, axis_json: string} $baseParams
     * @param list<string> $keys
     *
     * @return array<string, MetricResult>
     */
    private function queryCountMetricsFromDb(
        Connection $connection,
        array $baseParams,
        array $keys,
        int $axisCount,
        string $granularity,
    ): array {
        $sql = $this->excludedFilterCteSql() . <<<'SQL'
            SELECT
                'approvals_given'::text AS metric_key,
                ka.user_id,
                b.idx,
                COUNT(*)::integer AS cnt
            FROM kept_approvals ka
            JOIN buckets b
                ON ka.created_at > (b.end_ts - (CAST(:rolling_seconds AS BIGINT) * INTERVAL '1 second'))
               AND ka.created_at <= b.end_ts
            GROUP BY ka.user_id, b.idx
            UNION ALL
            SELECT
                'discussions_started'::text AS metric_key,
                kd.user_id,
                b.idx,
                COUNT(*)::integer AS cnt
            FROM kept_discussions kd
            JOIN buckets b
                ON kd.created_at > (b.end_ts - (CAST(:rolling_seconds AS BIGINT) * INTERVAL '1 second'))
               AND kd.created_at <= b.end_ts
            GROUP BY kd.user_id, b.idx
            UNION ALL
            SELECT
                'merged_count'::text AS metric_key,
                m.author_id AS user_id,
                b.idx,
                COUNT(*)::integer AS cnt
            FROM kept_mrs m
            JOIN buckets b
                ON m.state = 'merged'
               AND m.merged_at IS NOT NULL
               AND m.merged_at > (b.start_ts - (CAST(:merged_seconds AS BIGINT) * INTERVAL '1 second'))
               AND m.merged_at <= b.start_ts
            GROUP BY m.author_id, b.idx
            UNION ALL
            SELECT
                'stale_count'::text AS metric_key,
                m.author_id AS user_id,
                b.idx,
                COUNT(*)::integer AS cnt
            FROM kept_mrs m
            JOIN buckets b
                ON m.state = 'opened'
               AND m.created_at < b.start_ts
               AND m.created_at < (b.start_ts - (CAST(:stale_seconds AS BIGINT) * INTERVAL '1 second'))
            GROUP BY m.author_id, b.idx
            SQL;

        $params = $baseParams;
        $params['rolling_seconds'] = AppConfig::ROLLING_WINDOW_DAYS * 86400;
        $params['merged_seconds'] = AppConfig::MERGED_WINDOW_DAYS * 86400;
        $params['stale_seconds'] = AppConfig::STALE_DAYS * 86400;
        $rows = DbRows::list($connection, $sql, $params);

        /** @var array<string, array<string, list<int>>> $byMetric */
        $byMetric = [];
        foreach ($rows as $row) {
            $metric = (string) $row['metric_key'];
            $uid = (string) ((int) $row['user_id']);
            $idx = (int) $row['idx'];
            if (!array_key_exists($metric, $byMetric)) {
                $byMetric[$metric] = [];
            }
            if (!array_key_exists($uid, $byMetric[$metric])) {
                $byMetric[$metric][$uid] = array_fill(0, $axisCount, 0);
            }
            $byMetric[$metric][$uid][$idx] = (int) $row['cnt'];
        }

        $results = [];
        foreach (['approvals_given', 'discussions_started', 'merged_count', 'stale_count'] as $metricKey) {
            /** @var array<string, Series> $persons */
            $persons = [];
            foreach ($byMetric[$metricKey] ?? [] as $uid => $values) {
                $series = new Series($keys, $values);
                if (!$this->hasData($series)) {
                    continue;
                }
                $persons[$uid] = $series;
            }
            ksort($persons);
            $results[$metricKey] = new MetricResult($granularity, 'count', false, $persons);
        }

        return $results;
    }

    /**
     * @param array{exclude_json: string, axis_json: string} $baseParams
     * @param list<string> $keys
     */
    private function queryCoverageFromDb(
        Connection $connection,
        array $baseParams,
        array $keys,
        int $axisCount,
        string $granularity,
    ): MetricResult {
        $sql = $this->excludedFilterCteSql() . <<<'SQL'
            ,
            reviewed_pairs AS (
                SELECT DISTINCT user_id, merge_request_id FROM (
                    SELECT user_id, merge_request_id FROM kept_approvals
                    UNION ALL
                    SELECT user_id, merge_request_id FROM kept_discussions
                ) r
            ),
            opened_per_bucket AS (
                SELECT b.idx, m.id AS mr_id
                FROM buckets b
                JOIN kept_mrs m
                    ON m.created_at > (b.start_ts - (CAST(:coverage_seconds AS BIGINT) * INTERVAL '1 second'))
                   AND m.created_at <= b.start_ts
            ),
            opened_counts AS (
                SELECT idx, COUNT(*)::double precision AS opened_cnt
                FROM opened_per_bucket
                GROUP BY idx
            )
            SELECT
                ku.id AS user_id,
                oc.idx,
                (
                    COUNT(opb.mr_id) FILTER (
                        WHERE EXISTS (
                            SELECT 1
                            FROM reviewed_pairs rp
                            WHERE rp.user_id = ku.id AND rp.merge_request_id = opb.mr_id
                        )
                    )::double precision / oc.opened_cnt
                ) * 100.0 AS pct
            FROM kept_users ku
            CROSS JOIN opened_counts oc
            JOIN opened_per_bucket opb ON opb.idx = oc.idx
            GROUP BY ku.id, oc.idx, oc.opened_cnt
            ORDER BY ku.id, oc.idx
            SQL;

        $params = $baseParams;
        $params['coverage_seconds'] = AppConfig::COVERAGE_WINDOW_DAYS * 86400;
        $rows = DbRows::list($connection, $sql, $params);

        /** @var array<string, list<float|null>> $byUser */
        $byUser = [];
        foreach ($rows as $row) {
            $uid = (string) ((int) $row['user_id']);
            $idx = (int) $row['idx'];
            if (!array_key_exists($uid, $byUser)) {
                $byUser[$uid] = array_fill(0, $axisCount, null);
            }
            $byUser[$uid][$idx] = (float) $row['pct'];
        }

        /** @var array<string, Series> $persons */
        $persons = [];
        foreach ($byUser as $uid => $values) {
            $series = new Series($keys, $values);
            if (!$this->hasData($series, true)) {
                continue;
            }
            $persons[$uid] = $series;
        }
        ksort($persons);

        return new MetricResult($granularity, 'percent', false, $persons);
    }

    /**
     * @param list<array{key: string, start: int}> $axis
     *
     * @return list<int>
     */
    private function bucketEnds(array $axis): array
    {
        $ends = [];
        $total = count($axis);
        foreach ($axis as $index => $bucket) {
            if ($index + 1 < $total) {
                $ends[] = $axis[$index + 1]['start'];
            } else {
                $step = $total > 1 ? $bucket['start'] - $axis[$index - 1]['start'] : 86400;
                $ends[] = $bucket['start'] + $step;
            }
        }

        return $ends;
    }
}
