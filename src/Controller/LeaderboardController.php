<?php

declare(strict_types=1);

namespace App\Controller;

use App\Metrics\LeaderboardCalculator;
use App\ReadModel\DatasetRepository;
use Symfony\Component\HttpFoundation\JsonResponse;
use Symfony\Component\HttpFoundation\Request;
use Symfony\Component\Routing\Attribute\Route;

use function time;

/**
 * Serves 30-day rolling Leaderboard rankings across the 7 directional metrics
 * and 3 separated neutral metrics, supporting `mean` and `median` modes.
 */
final class LeaderboardController
{
    public function __construct(
        private readonly DatasetRepository $dataset,
        private readonly LeaderboardCalculator $calculator,
    ) {
    }

    #[Route('/api/leaderboard', name: 'api_leaderboard', methods: ['GET'])]
    public function index(Request $request): JsonResponse
    {
        $rawMode = (string) $request->query->get('mode', LeaderboardCalculator::MODE_MEAN);
        $mode = $rawMode === LeaderboardCalculator::MODE_MEDIAN
            ? LeaderboardCalculator::MODE_MEDIAN
            : LeaderboardCalculator::MODE_MEAN;

        return new JsonResponse($this->calculator->compute($this->dataset->load(), time(), $mode));
    }
}
