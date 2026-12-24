<?php

declare(strict_types=1);

namespace App\Metrics;

use App\Config\AppConfig;
use App\ReadModel\Dataset;
use App\Shared\Infrastructure\Persistence\DbRows;
use App\Shared\Infrastructure\Persistence\PortableTimestamp;
use Doctrine\DBAL\Connection;
use LogicException;

use function abs;
use function array_key_exists;
use function array_sum;
use function count;
use function floor;
use function gmdate;
use function json_encode;
use function min;
use function sort;
use function strcmp;
use function strtolower;
use function trim;
use function usort;

use const DATE_ATOM;

/**
 * Computes 30-day rolling Leaderboard rankings across the 7 directional metrics
 * (with explicit better-direction ranking) and 3 separated neutral metrics,
 * supporting both `mean` and `median` aggregation.
 *
 * Production requests execute {@see computeFromDatabase()} directly inside
 * PostgreSQL using `AVG()`, `percentile_cont(0.5)`, `FILTER (WHERE ...)`,
 * `DISTINCT ON`, `v_mr_current_sizes`, and `RANK() OVER (...)` so no large MR,
 * commit, approval, or discussion arrays are hydrated into PHP memory.
 * {@see compute()} remains available for pure in-memory unit tests.
 */
final class LeaderboardCalculator
{
    public const MODE_MEAN = 'mean';
    public const MODE_MEDIAN = 'median';
    public const WINDOW_DAYS = 30;

    private const DIRECTIONAL_META = [
        [
            'key' => 'coverage',
            'title' => 'Coverage %',
            'unit' => 'percent',
            'category' => 'directional',
            'direction' => 'higher',
            'direction_label' => 'Higher ↑',
            'supports_mean_median' => false,
        ],
        [
            'key' => 'time_to_review',
            'title' => 'Time to review',
            'unit' => 'seconds',
            'category' => 'directional',
            'direction' => 'lower',
            'direction_label' => 'Lower ↓',
            'supports_mean_median' => true,
        ],
        [
            'key' => 'stale_count',
            'title' => 'Stale MRs',
            'unit' => 'count',
            'category' => 'directional',
            'direction' => 'lower',
            'direction_label' => 'Lower ↓',
            'supports_mean_median' => false,
        ],
        [
            'key' => 'time_to_first_approve',
            'title' => 'Time to first approve',
            'unit' => 'seconds',
            'category' => 'directional',
            'direction' => 'lower',
            'direction_label' => 'Lower ↓',
            'supports_mean_median' => true,
        ],
        [
            'key' => 'time_to_merge',
            'title' => 'Time to merge',
            'unit' => 'seconds',
            'category' => 'directional',
            'direction' => 'lower',
            'direction_label' => 'Lower ↓',
            'supports_mean_median' => true,
        ],
        [
            'key' => 'first_response_time',
            'title' => 'First response time',
            'unit' => 'seconds',
            'category' => 'directional',
            'direction' => 'lower',
            'direction_label' => 'Lower ↓',
            'supports_mean_median' => true,
        ],
        [
            'key' => 'merged_count',
            'title' => 'Merged MR count',
            'unit' => 'count',
            'category' => 'directional',
            'direction' => 'higher',
            'direction_label' => 'Higher ↑',
            'supports_mean_median' => false,
        ],
    ];

    private const NEUTRAL_META = [
        [
            'key' => 'approvals_given',
            'title' => 'Approvals given',
            'unit' => 'count',
            'category' => 'neutral',
            'direction' => 'neutral',
            'direction_label' => 'Neutral',
            'supports_mean_median' => false,
        ],
        [
            'key' => 'discussions_started',
            'title' => 'Discussions started',
            'unit' => 'count',
            'category' => 'neutral',
            'direction' => 'neutral',
            'direction_label' => 'Neutral',
            'supports_mean_median' => false,
        ],
        [
            'key' => 'mr_size',
            'title' => 'MR size',
            'unit' => 'lines',
            'category' => 'neutral',
            'direction' => 'neutral',
            'direction_label' => 'Neutral',
            'supports_mean_median' => true,
        ],
    ];

    public function __construct(private readonly null|Connection $connection = null)
    {
    }

    /**
     * Computes all 10 Leaderboard cards directly in PostgreSQL using CTEs,
     * `percentile_cont(0.5)` / `AVG()`, `FILTER (WHERE ...)`, `RANK() OVER`,
     * and SQL-level `?exclude_users` filtering.
     *
     * @param list<string> $excludeUsers
     *
     * @return array{
     *   window_days: int,
     *   mode: string,
     *   generated_at: string,
     *   directional: list<array<string, mixed>>,
     *   neutral: list<array<string, mixed>>
     * }
     */
    public function computeFromDatabase(
        int $now,
        string $mode = self::MODE_MEAN,
        array $excludeUsers = [],
        null|Connection $connection = null,
    ): array {
        $conn = $connection ?? $this->connection;
        if ($conn === null) {
            throw new LogicException('LeaderboardCalculator::computeFromDatabase() requires a DBAL Connection.');
        }

        $resolvedMode = $mode === self::MODE_MEDIAN ? self::MODE_MEDIAN : self::MODE_MEAN;
        $windowStart = $now - (self::WINDOW_DAYS * 86400);
        $staleThreshold = $now - (AppConfig::STALE_DAYS * 86400);

        $aggExpr = $resolvedMode === self::MODE_MEDIAN
            ? 'percentile_cont(0.5) WITHIN GROUP (ORDER BY sample_val)::double precision'
            : 'AVG(sample_val)::double precision';

        $excludeTokens = [];
        foreach ($excludeUsers as $raw) {
            $token = strtolower(trim($raw));
            if ($token !== '') {
                $excludeTokens[] = $token;
            }
        }

        $sql = <<<SQL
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
                SELECT u.id, u.name, u.username, u.avatar_url, u.mr_count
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
            opened_30d AS (
                SELECT m.id
                FROM kept_mrs m
                WHERE m.created_at > CAST(:window_start AS TIMESTAMP)
                  AND m.created_at <= CAST(:now_ts AS TIMESTAMP)
            ),
            coverage_rows AS (
                SELECT
                    'coverage'::text AS metric_key,
                    ku.id AS user_id,
                    (
                        COUNT(DISTINCT o.id) FILTER (
                            WHERE EXISTS (
                                SELECT 1 FROM kept_approvals ka
                                WHERE ka.merge_request_id = o.id AND ka.user_id = ku.id
                            ) OR EXISTS (
                                SELECT 1 FROM kept_discussions kd
                                WHERE kd.merge_request_id = o.id AND kd.user_id = ku.id
                            )
                        )::double precision
                        / NULLIF((SELECT COUNT(*) FROM opened_30d), 0)::double precision
                    ) * 100.0 AS val,
                    FALSE AS is_int,
                    FALSE AS lower_is_better
                FROM kept_users ku
                CROSS JOIN opened_30d o
                GROUP BY ku.id
            ),
            review_first_events AS (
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
            time_to_review_samples AS (
                SELECT
                    rfe.user_id,
                    EXTRACT(EPOCH FROM (rfe.first_at - m.created_at))::double precision AS sample_val
                FROM review_first_events rfe
                JOIN kept_mrs m ON m.id = rfe.merge_request_id
                WHERE rfe.first_at > CAST(:window_start AS TIMESTAMP)
                  AND rfe.first_at <= CAST(:now_ts AS TIMESTAMP)
            ),
            time_to_review_rows AS (
                SELECT
                    'time_to_review'::text AS metric_key,
                    user_id,
                    {$aggExpr} AS val,
                    FALSE AS is_int,
                    TRUE AS lower_is_better
                FROM time_to_review_samples
                GROUP BY user_id
            ),
            stale_count_rows AS (
                SELECT
                    'stale_count'::text AS metric_key,
                    u_ids.user_id,
                    COUNT(m.id) FILTER (
                        WHERE m.state = 'opened'
                          AND m.created_at < CAST(:stale_threshold AS TIMESTAMP)
                    )::double precision AS val,
                    TRUE AS is_int,
                    TRUE AS lower_is_better
                FROM (
                    SELECT id AS user_id FROM kept_users
                    UNION
                    SELECT author_id AS user_id
                    FROM kept_mrs
                    WHERE state = 'opened' AND created_at < CAST(:stale_threshold AS TIMESTAMP)
                ) u_ids
                LEFT JOIN kept_mrs m ON m.author_id = u_ids.user_id
                GROUP BY u_ids.user_id
            ),
            first_approvals AS (
                SELECT DISTINCT ON (ka.merge_request_id)
                    ka.merge_request_id,
                    ka.user_id,
                    ka.created_at
                FROM kept_approvals ka
                ORDER BY ka.merge_request_id, ka.created_at ASC
            ),
            time_to_first_approve_samples AS (
                SELECT
                    fa.user_id,
                    EXTRACT(EPOCH FROM (fa.created_at - m.created_at))::double precision AS sample_val
                FROM first_approvals fa
                JOIN kept_mrs m ON m.id = fa.merge_request_id
                WHERE fa.created_at > CAST(:window_start AS TIMESTAMP)
                  AND fa.created_at <= CAST(:now_ts AS TIMESTAMP)
            ),
            time_to_first_approve_rows AS (
                SELECT
                    'time_to_first_approve'::text AS metric_key,
                    user_id,
                    {$aggExpr} AS val,
                    FALSE AS is_int,
                    TRUE AS lower_is_better
                FROM time_to_first_approve_samples
                GROUP BY user_id
            ),
            time_to_merge_samples AS (
                SELECT
                    m.author_id AS user_id,
                    EXTRACT(EPOCH FROM (m.merged_at - m.created_at))::double precision AS sample_val
                FROM kept_mrs m
                WHERE m.state = 'merged'
                  AND m.merged_at IS NOT NULL
                  AND m.merged_at > CAST(:window_start AS TIMESTAMP)
                  AND m.merged_at <= CAST(:now_ts AS TIMESTAMP)
            ),
            time_to_merge_rows AS (
                SELECT
                    'time_to_merge'::text AS metric_key,
                    user_id,
                    {$aggExpr} AS val,
                    FALSE AS is_int,
                    TRUE AS lower_is_better
                FROM time_to_merge_samples
                GROUP BY user_id
            ),
            first_discussions AS (
                SELECT
                    kd.merge_request_id,
                    kd.user_id,
                    MIN(kd.created_at) AS first_at
                FROM kept_discussions kd
                GROUP BY kd.merge_request_id, kd.user_id
            ),
            first_response_time_samples AS (
                SELECT
                    fd.user_id,
                    EXTRACT(EPOCH FROM (fd.first_at - m.created_at))::double precision AS sample_val
                FROM first_discussions fd
                JOIN kept_mrs m ON m.id = fd.merge_request_id
                WHERE fd.first_at > CAST(:window_start AS TIMESTAMP)
                  AND fd.first_at <= CAST(:now_ts AS TIMESTAMP)
            ),
            first_response_time_rows AS (
                SELECT
                    'first_response_time'::text AS metric_key,
                    user_id,
                    {$aggExpr} AS val,
                    FALSE AS is_int,
                    TRUE AS lower_is_better
                FROM first_response_time_samples
                GROUP BY user_id
            ),
            merged_count_rows AS (
                SELECT
                    'merged_count'::text AS metric_key,
                    u_ids.user_id,
                    COUNT(m.id) FILTER (
                        WHERE m.state = 'merged'
                          AND m.merged_at IS NOT NULL
                          AND m.merged_at > CAST(:window_start AS TIMESTAMP)
                          AND m.merged_at <= CAST(:now_ts AS TIMESTAMP)
                    )::double precision AS val,
                    TRUE AS is_int,
                    FALSE AS lower_is_better
                FROM (
                    SELECT id AS user_id FROM kept_users
                    UNION
                    SELECT author_id AS user_id
                    FROM kept_mrs
                    WHERE state = 'merged'
                      AND merged_at IS NOT NULL
                      AND merged_at > CAST(:window_start AS TIMESTAMP)
                      AND merged_at <= CAST(:now_ts AS TIMESTAMP)
                ) u_ids
                LEFT JOIN kept_mrs m ON m.author_id = u_ids.user_id
                GROUP BY u_ids.user_id
            ),
            approvals_given_rows AS (
                SELECT
                    'approvals_given'::text AS metric_key,
                    u_ids.user_id,
                    COUNT(ka.merge_request_id) FILTER (
                        WHERE ka.created_at > CAST(:window_start AS TIMESTAMP)
                          AND ka.created_at <= CAST(:now_ts AS TIMESTAMP)
                    )::double precision AS val,
                    TRUE AS is_int,
                    FALSE AS lower_is_better
                FROM (
                    SELECT id AS user_id FROM kept_users
                    UNION
                    SELECT user_id
                    FROM kept_approvals
                    WHERE created_at > CAST(:window_start AS TIMESTAMP)
                      AND created_at <= CAST(:now_ts AS TIMESTAMP)
                ) u_ids
                LEFT JOIN kept_approvals ka ON ka.user_id = u_ids.user_id
                GROUP BY u_ids.user_id
            ),
            discussions_started_rows AS (
                SELECT
                    'discussions_started'::text AS metric_key,
                    u_ids.user_id,
                    COUNT(kd.merge_request_id) FILTER (
                        WHERE kd.created_at > CAST(:window_start AS TIMESTAMP)
                          AND kd.created_at <= CAST(:now_ts AS TIMESTAMP)
                    )::double precision AS val,
                    TRUE AS is_int,
                    FALSE AS lower_is_better
                FROM (
                    SELECT id AS user_id FROM kept_users
                    UNION
                    SELECT user_id
                    FROM kept_discussions
                    WHERE created_at > CAST(:window_start AS TIMESTAMP)
                      AND created_at <= CAST(:now_ts AS TIMESTAMP)
                ) u_ids
                LEFT JOIN kept_discussions kd ON kd.user_id = u_ids.user_id
                GROUP BY u_ids.user_id
            ),
            mr_size_samples AS (
                SELECT
                    m.author_id AS user_id,
                    sz.line_count AS sample_val
                FROM kept_mrs m
                JOIN v_mr_current_sizes sz ON sz.merge_request_id = m.id
                WHERE m.created_at > CAST(:window_start AS TIMESTAMP)
                  AND m.created_at <= CAST(:now_ts AS TIMESTAMP)
            ),
            mr_size_rows AS (
                SELECT
                    'mr_size'::text AS metric_key,
                    user_id,
                    {$aggExpr} AS val,
                    FALSE AS is_int,
                    FALSE AS lower_is_better
                FROM mr_size_samples
                GROUP BY user_id
            ),
            all_metrics AS (
                SELECT * FROM coverage_rows
                UNION ALL SELECT * FROM time_to_review_rows
                UNION ALL SELECT * FROM stale_count_rows
                UNION ALL SELECT * FROM time_to_first_approve_rows
                UNION ALL SELECT * FROM time_to_merge_rows
                UNION ALL SELECT * FROM first_response_time_rows
                UNION ALL SELECT * FROM merged_count_rows
                UNION ALL SELECT * FROM approvals_given_rows
                UNION ALL SELECT * FROM discussions_started_rows
                UNION ALL SELECT * FROM mr_size_rows
            )
            SELECT
                am.metric_key,
                am.user_id,
                am.val,
                am.is_int,
                COALESCE(u.name, 'Unknown') AS user_name,
                COALESCE(u.username, '') AS username,
                u.avatar_url,
                RANK() OVER (
                    PARTITION BY am.metric_key
                    ORDER BY
                        CASE
                            WHEN am.lower_is_better THEN ROUND(am.val::numeric, 9)
                            ELSE -ROUND(am.val::numeric, 9)
                        END ASC
                ) AS rank
            FROM all_metrics am
            LEFT JOIN users u ON u.id = am.user_id
            ORDER BY
                am.metric_key ASC,
                rank ASC,
                COALESCE(u.mr_count, 0) DESC,
                COALESCE(u.name, 'Unknown') ASC
            SQL;

        $rows = DbRows::list($conn, $sql, [
            'exclude_json' => json_encode($excludeTokens) ?: '[]',
            'window_start' => PortableTimestamp::toStorage($windowStart),
            'now_ts' => PortableTimestamp::toStorage($now),
            'stale_threshold' => PortableTimestamp::toStorage($staleThreshold),
        ]);

        /** @var array<string, list<array{rank: int, user: array{id: int, name: string, username: string, avatar_url: null|string}, value: float|int}>> $entriesByMetric */
        $entriesByMetric = [];
        foreach ($rows as $row) {
            $key = (string) $row['metric_key'];
            $isInt = (int) $row['is_int'] === 1;
            $entriesByMetric[$key][] = [
                'rank' => (int) $row['rank'],
                'user' => [
                    'id' => (int) $row['user_id'],
                    'name' => (string) $row['user_name'],
                    'username' => (string) $row['username'],
                    'avatar_url' => $row['avatar_url'] === null ? null : (string) $row['avatar_url'],
                ],
                'value' => $isInt ? (int) $row['val'] : (float) $row['val'],
            ];
        }

        $directional = [];
        foreach (self::DIRECTIONAL_META as $meta) {
            $directional[] = [
                'key' => $meta['key'],
                'title' => $meta['title'],
                'unit' => $meta['unit'],
                'category' => $meta['category'],
                'direction' => $meta['direction'],
                'direction_label' => $meta['direction_label'],
                'supports_mean_median' => $meta['supports_mean_median'],
                'entries' => $entriesByMetric[$meta['key']] ?? [],
            ];
        }

        $neutral = [];
        foreach (self::NEUTRAL_META as $meta) {
            $neutral[] = [
                'key' => $meta['key'],
                'title' => $meta['title'],
                'unit' => $meta['unit'],
                'category' => $meta['category'],
                'direction' => $meta['direction'],
                'direction_label' => $meta['direction_label'],
                'supports_mean_median' => $meta['supports_mean_median'],
                'entries' => $entriesByMetric[$meta['key']] ?? [],
            ];
        }

        return [
            'window_days' => self::WINDOW_DAYS,
            'mode' => $resolvedMode,
            'generated_at' => gmdate(DATE_ATOM, $now),
            'directional' => $directional,
            'neutral' => $neutral,
        ];
    }

    /**
     * Pure in-memory computation over a {@see Dataset} (kept for deterministic
     * unit tests and offline fixture generation).
     *
     * @return array{
     *   window_days: int,
     *   mode: string,
     *   generated_at: string,
     *   directional: list<array<string, mixed>>,
     *   neutral: list<array<string, mixed>>
     * }
     */
    public function compute(Dataset $data, int $now, string $mode = self::MODE_MEAN): array
    {
        $resolvedMode = $mode === self::MODE_MEDIAN ? self::MODE_MEDIAN : self::MODE_MEAN;
        $windowStart = $now - (self::WINDOW_DAYS * 86400);
        $usersById = $this->indexUsers($data);

        $valuesByMetric = [
            'coverage' => $this->coverage($data, $usersById, $windowStart, $now),
            'time_to_review' => $this->timeToReview($data, $windowStart, $now, $resolvedMode),
            'stale_count' => $this->staleCount($data, $usersById, $now),
            'time_to_first_approve' => $this->timeToFirstApprove($data, $windowStart, $now, $resolvedMode),
            'time_to_merge' => $this->timeToMerge($data, $windowStart, $now, $resolvedMode),
            'first_response_time' => $this->firstResponseTime($data, $windowStart, $now, $resolvedMode),
            'merged_count' => $this->mergedCount($data, $usersById, $windowStart, $now),
            'approvals_given' => $this->approvalsGiven($data, $usersById, $windowStart, $now),
            'discussions_started' => $this->discussionsStarted($data, $usersById, $windowStart, $now),
            'mr_size' => $this->mrSize($data, $windowStart, $now, $resolvedMode),
        ];

        $directional = [];
        foreach (self::DIRECTIONAL_META as $meta) {
            $directional[] = $this->buildMetricCard($meta, $valuesByMetric[$meta['key']], $usersById);
        }

        $neutral = [];
        foreach (self::NEUTRAL_META as $meta) {
            $neutral[] = $this->buildMetricCard($meta, $valuesByMetric[$meta['key']], $usersById);
        }

        return [
            'window_days' => self::WINDOW_DAYS,
            'mode' => $resolvedMode,
            'generated_at' => gmdate(DATE_ATOM, $now),
            'directional' => $directional,
            'neutral' => $neutral,
        ];
    }

    /**
     * @param array{
     *   key: string,
     *   title: string,
     *   unit: string,
     *   category: string,
     *   direction: string,
     *   direction_label: string,
     *   supports_mean_median: bool
     * } $meta
     * @param array<int, float|int> $valuesByUser
     * @param array<int, array{id: int, name: string, username: string, avatar_url: null|string, mr_count: int}> $users
     *
     * @return array<string, mixed>
     */
    private function buildMetricCard(array $meta, array $valuesByUser, array $users): array
    {
        $rows = [];
        foreach ($valuesByUser as $userId => $value) {
            $user = $users[$userId] ?? [
                'id' => $userId,
                'name' => 'Unknown',
                'username' => '',
                'avatar_url' => null,
                'mr_count' => 0,
            ];
            $rows[] = [
                'user' => [
                    'id' => $user['id'],
                    'name' => $user['name'],
                    'username' => $user['username'],
                    'avatar_url' => $user['avatar_url'],
                ],
                'mr_count' => $user['mr_count'],
                'value' => $value,
            ];
        }

        $lowerIsBetter = $meta['direction'] === 'lower';
        usort($rows, static function (array $a, array $b) use ($lowerIsBetter): int {
            $va = (float) $a['value'];
            $vb = (float) $b['value'];
            if (abs($va - $vb) > 1e-9) {
                return $lowerIsBetter ? ($va <=> $vb) : ($vb <=> $va);
            }

            $byMrCount = $b['mr_count'] <=> $a['mr_count'];
            if ($byMrCount !== 0) {
                return $byMrCount;
            }

            return strcmp($a['user']['name'], $b['user']['name']);
        });

        $entries = [];
        $prevValue = null;
        $prevRank = 0;
        foreach ($rows as $index => $row) {
            $val = (float) $row['value'];
            $rank = ($prevValue !== null && abs($val - $prevValue) <= 1e-9) ? $prevRank : ($index + 1);
            $prevValue = $val;
            $prevRank = $rank;

            $entries[] = [
                'rank' => $rank,
                'user' => $row['user'],
                'value' => $row['value'],
            ];
        }

        return [
            'key' => $meta['key'],
            'title' => $meta['title'],
            'unit' => $meta['unit'],
            'category' => $meta['category'],
            'direction' => $meta['direction'],
            'direction_label' => $meta['direction_label'],
            'supports_mean_median' => $meta['supports_mean_median'],
            'entries' => $entries,
        ];
    }

    /**
     * @param array<int, array{id: int, name: string, username: string, avatar_url: null|string, mr_count: int}> $users
     *
     * @return array<int, float>
     */
    private function coverage(Dataset $data, array $users, int $windowStart, int $now): array
    {
        $openedIds = [];
        foreach ($data->mrs as $mr) {
            $created = (int) $mr['created_at'];
            if ($created > $windowStart && $created <= $now) {
                $openedIds[] = (int) $mr['id'];
            }
        }

        $openedCount = count($openedIds);
        if ($openedCount === 0) {
            return [];
        }

        $reviewedByUser = [];
        foreach ($data->approvals as $approval) {
            $reviewedByUser[(int) $approval['user_id']][(int) $approval['merge_request_id']] = true;
        }
        foreach ($data->discussions as $discussion) {
            $reviewedByUser[(int) $discussion['user_id']][(int) $discussion['merge_request_id']] = true;
        }

        $out = [];
        foreach ($users as $userId => $_user) {
            $reviewed = 0;
            foreach ($openedIds as $openedId) {
                if (array_key_exists($openedId, $reviewedByUser[$userId] ?? [])) {
                    $reviewed++;
                }
            }
            $out[$userId] = ($reviewed / $openedCount) * 100.0;
        }

        return $out;
    }

    /**
     * @return array<int, float>
     */
    private function timeToReview(Dataset $data, int $windowStart, int $now, string $mode): array
    {
        $samples = [];
        foreach ($data->mrs as $mr) {
            $mrId = (int) $mr['id'];
            $createdAt = (int) $mr['created_at'];
            $activities = [];

            foreach ($data->approvals as $approval) {
                if ((int) $approval['merge_request_id'] !== $mrId) {
                    continue;
                }
                $activities = $this->earliest($activities, (int) $approval['user_id'], (int) $approval['created_at']);
            }
            foreach ($data->discussions as $discussion) {
                if ((int) $discussion['merge_request_id'] !== $mrId) {
                    continue;
                }
                $activities = $this->earliest(
                    $activities,
                    (int) $discussion['user_id'],
                    (int) $discussion['created_at'],
                );
            }

            foreach ($activities as $userId => $activityAt) {
                if ($activityAt > $windowStart && $activityAt <= $now) {
                    $samples[$userId][] = (float) ($activityAt - $createdAt);
                }
            }
        }

        return $this->aggregateSamples($samples, $mode);
    }

    /**
     * @param array<int, array{id: int, name: string, username: string, avatar_url: null|string, mr_count: int}> $users
     *
     * @return array<int, int>
     */
    private function staleCount(Dataset $data, array $users, int $now): array
    {
        $threshold = $now - (AppConfig::STALE_DAYS * 86400);
        $counts = [];
        foreach ($users as $userId => $_user) {
            $counts[$userId] = 0;
        }

        foreach ($data->mrs as $mr) {
            if ((string) $mr['state'] !== 'opened') {
                continue;
            }
            if ((int) $mr['created_at'] >= $threshold) {
                continue;
            }
            $authorId = (int) $mr['author_id'];
            $counts[$authorId] = ($counts[$authorId] ?? 0) + 1;
        }

        return $counts;
    }

    /**
     * @return array<int, float>
     */
    private function timeToFirstApprove(Dataset $data, int $windowStart, int $now, string $mode): array
    {
        $samples = [];
        foreach ($data->mrs as $mr) {
            $mrId = (int) $mr['id'];
            $createdAt = (int) $mr['created_at'];
            $approvals = [];

            foreach ($data->approvals as $approval) {
                if ((int) $approval['merge_request_id'] !== $mrId) {
                    continue;
                }
                $approvals[] = [
                    'user_id' => (int) $approval['user_id'],
                    'created_at' => (int) $approval['created_at'],
                ];
            }

            if ($approvals === []) {
                continue;
            }

            usort($approvals, static fn (array $a, array $b): int => $a['created_at'] <=> $b['created_at']);
            $first = $approvals[0];
            if ($first['created_at'] > $windowStart && $first['created_at'] <= $now) {
                $samples[$first['user_id']][] = (float) ($first['created_at'] - $createdAt);
            }
        }

        return $this->aggregateSamples($samples, $mode);
    }

    /**
     * @return array<int, float>
     */
    private function timeToMerge(Dataset $data, int $windowStart, int $now, string $mode): array
    {
        $samples = [];
        foreach ($data->mrs as $mr) {
            if ((string) $mr['state'] !== 'merged') {
                continue;
            }
            $mergedAt = $mr['merged_at'];
            if ($mergedAt === null) {
                continue;
            }
            $merged = (int) $mergedAt;
            if ($merged <= $windowStart || $merged > $now) {
                continue;
            }
            $samples[(int) $mr['author_id']][] = (float) ($merged - (int) $mr['created_at']);
        }

        return $this->aggregateSamples($samples, $mode);
    }

    /**
     * @return array<int, float>
     */
    private function firstResponseTime(Dataset $data, int $windowStart, int $now, string $mode): array
    {
        $samples = [];
        foreach ($data->mrs as $mr) {
            $mrId = (int) $mr['id'];
            $createdAt = (int) $mr['created_at'];
            $activities = [];

            foreach ($data->discussions as $discussion) {
                if ((int) $discussion['merge_request_id'] !== $mrId) {
                    continue;
                }
                $activities = $this->earliest(
                    $activities,
                    (int) $discussion['user_id'],
                    (int) $discussion['created_at'],
                );
            }

            foreach ($activities as $userId => $activityAt) {
                if ($activityAt > $windowStart && $activityAt <= $now) {
                    $samples[$userId][] = (float) ($activityAt - $createdAt);
                }
            }
        }

        return $this->aggregateSamples($samples, $mode);
    }

    /**
     * @param array<int, array{id: int, name: string, username: string, avatar_url: null|string, mr_count: int}> $users
     *
     * @return array<int, int>
     */
    private function mergedCount(Dataset $data, array $users, int $windowStart, int $now): array
    {
        $counts = [];
        foreach ($users as $userId => $_user) {
            $counts[$userId] = 0;
        }

        foreach ($data->mrs as $mr) {
            if ((string) $mr['state'] !== 'merged') {
                continue;
            }
            $mergedAt = $mr['merged_at'];
            if ($mergedAt === null) {
                continue;
            }
            $merged = (int) $mergedAt;
            if ($merged <= $windowStart || $merged > $now) {
                continue;
            }
            $authorId = (int) $mr['author_id'];
            $counts[$authorId] = ($counts[$authorId] ?? 0) + 1;
        }

        return $counts;
    }

    /**
     * @param array<int, array{id: int, name: string, username: string, avatar_url: null|string, mr_count: int}> $users
     *
     * @return array<int, int>
     */
    private function approvalsGiven(Dataset $data, array $users, int $windowStart, int $now): array
    {
        $counts = [];
        foreach ($users as $userId => $_user) {
            $counts[$userId] = 0;
        }

        foreach ($data->approvals as $approval) {
            $at = (int) $approval['created_at'];
            if ($at <= $windowStart || $at > $now) {
                continue;
            }
            $userId = (int) $approval['user_id'];
            $counts[$userId] = ($counts[$userId] ?? 0) + 1;
        }

        return $counts;
    }

    /**
     * @param array<int, array{id: int, name: string, username: string, avatar_url: null|string, mr_count: int}> $users
     *
     * @return array<int, int>
     */
    private function discussionsStarted(Dataset $data, array $users, int $windowStart, int $now): array
    {
        $counts = [];
        foreach ($users as $userId => $_user) {
            $counts[$userId] = 0;
        }

        foreach ($data->discussions as $discussion) {
            $at = (int) $discussion['created_at'];
            if ($at <= $windowStart || $at > $now) {
                continue;
            }
            $userId = (int) $discussion['user_id'];
            $counts[$userId] = ($counts[$userId] ?? 0) + 1;
        }

        return $counts;
    }

    /**
     * @return array<int, float>
     */
    private function mrSize(Dataset $data, int $windowStart, int $now, string $mode): array
    {
        $samples = [];
        foreach ($data->mrs as $mr) {
            $createdAt = (int) $mr['created_at'];
            if ($createdAt <= $windowStart || $createdAt > $now) {
                continue;
            }

            $mrId = (int) $mr['id'];
            $hasCommits = false;
            $size = 0;
            foreach ($data->commits as $commit) {
                if ((int) $commit['merge_request_id'] !== $mrId) {
                    continue;
                }
                if ((int) ($commit['current'] ?? 0) !== 1) {
                    continue;
                }
                $hasCommits = true;
                $size += (int) ($commit['additions'] ?? 0) + (int) ($commit['deletions'] ?? 0);
            }

            if ($hasCommits) {
                $samples[(int) $mr['author_id']][] = (float) $size;
            }
        }

        return $this->aggregateSamples($samples, $mode);
    }

    /**
     * @param array<int, list<float>> $samplesByUser
     *
     * @return array<int, float>
     */
    private function aggregateSamples(array $samplesByUser, string $mode): array
    {
        $out = [];
        foreach ($samplesByUser as $userId => $values) {
            $n = count($values);
            if ($n === 0) {
                continue;
            }

            if ($mode === self::MODE_MEDIAN) {
                sort($values);
                $mid = (int) floor($n / 2);
                $out[$userId] = $n % 2 === 1 ? $values[$mid] : ($values[$mid - 1] + $values[$mid]) / 2.0;
            } else {
                $out[$userId] = array_sum($values) / $n;
            }
        }

        return $out;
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
     * @return array<int, array{id: int, name: string, username: string, avatar_url: null|string, mr_count: int}>
     */
    private function indexUsers(Dataset $data): array
    {
        $users = [];
        foreach ($data->users as $user) {
            $id = (int) $user['id'];
            $users[$id] = [
                'id' => $id,
                'name' => (string) $user['name'],
                'username' => (string) $user['username'],
                'avatar_url' => $user['avatar_url'] === null ? null : (string) $user['avatar_url'],
                'mr_count' => (int) ($user['mr_count'] ?? 0),
            ];
        }

        return $users;
    }
}
