<?php

declare(strict_types=1);

namespace App\Controller;

use App\Metrics\LeaderboardCalculator;
use App\ReadModel\Dataset;
use App\ReadModel\DatasetRepository;
use Doctrine\DBAL\Connection;
use Symfony\Component\HttpFoundation\JsonResponse;
use Symfony\Component\HttpFoundation\Request;
use Symfony\Component\Routing\Attribute\Route;

use function time;

/**
 * Serves 30-day rolling Leaderboard rankings across the 7 directional metrics
 * and 3 separated neutral metrics, supporting `mean` and `median` modes and
 * optional per-browser `exclude_users` filtering directly in PostgreSQL.
 */
final class LeaderboardController
{
    public function __construct(
        private readonly DatasetRepository $dataset,
        private readonly LeaderboardCalculator $calculator,
        private readonly null|Connection $connection = null,
    ) {
    }

    #[Route('/api/leaderboard', name: 'api_leaderboard', methods: ['GET'])]
    public function index(Request $request): JsonResponse
    {
        $rawMode = (string) $request->query->get('mode', LeaderboardCalculator::MODE_MEAN);
        $mode = $rawMode === LeaderboardCalculator::MODE_MEDIAN
            ? LeaderboardCalculator::MODE_MEDIAN
            : LeaderboardCalculator::MODE_MEAN;
        $excludeUsers = Dataset::parseExcludeUsersParam($request->query->get('exclude_users'));

        if ($this->connection !== null) {
            return new JsonResponse(
                $this->calculator->computeFromDatabase(time(), $mode, $excludeUsers, $this->connection),
            );
        }

        return new JsonResponse(
            $this->calculator->compute($this->dataset->load()->excludingUsers($excludeUsers), time(), $mode),
        );
    }
}
