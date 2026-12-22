<?php

declare(strict_types=1);

namespace App\Metrics;

use App\Config\AppConfig;
use App\ReadModel\Dataset;

use function abs;
use function array_key_exists;
use function array_sum;
use function count;
use function floor;
use function gmdate;
use function min;
use function sort;
use function strcmp;
use function usort;

use const DATE_ATOM;

/**
 * Computes 30-day rolling Leaderboard rankings across the 7 directional metrics
 * (with explicit better-direction ranking) and 3 separated neutral metrics,
 * supporting both `mean` and `median` aggregation.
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

    /**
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
