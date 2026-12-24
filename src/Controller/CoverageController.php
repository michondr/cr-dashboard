<?php

declare(strict_types=1);

namespace App\Controller;

use App\ReadModel\DatasetRepository;
use App\ReadModel\KanbanClassifier;
use App\Review\Domain\MergeRequest\MergeRequestRepository;
use App\Review\Infrastructure\Coverage\CoverageService;
use Symfony\Component\HttpFoundation\JsonResponse;
use Symfony\Component\HttpFoundation\Request;
use Symfony\Component\Routing\Attribute\Route;

/**
 * Cobertura XML line coverage endpoint for the CR Viewer.
 *
 * `GET /api/mrs/{id}/coverage`
 */
final class CoverageController
{
    public function __construct(
        private readonly MergeRequestRepository $mergeRequests,
        private readonly DatasetRepository $datasetRepository,
        private readonly CoverageService $coverageService,
        private readonly KanbanClassifier $kanbanClassifier = new KanbanClassifier(),
    ) {
    }

    #[Route('/api/mrs/{id}/coverage', name: 'api_mr_coverage', methods: ['GET'], requirements: ['id' => '\d+'])]
    public function coverage(int $id, Request $request): JsonResponse
    {
        $mr = $this->mergeRequests->findById($id);
        if ($mr === null) {
            return new JsonResponse(['error' => 'Merge request not found.'], 404);
        }

        $dataset = $this->datasetRepository->load();
        $headSha = $this->kanbanClassifier->headShaFor($mr, $dataset);
        if ($headSha === null || $headSha === '') {
            return new JsonResponse([
                'available' => false,
                'commit_sha' => '',
                'pipeline_id' => null,
                'reason' => 'Merge request head commit SHA is not cached yet.',
                'files' => [],
                'cached' => false,
                'vpn_down' => false,
            ]);
        }

        $forceRefresh = $request->query->get('refresh') === '1';
        $result = $this->coverageService->getForMergeRequest(
            (int) $mr['project_id'],
            (int) $mr['iid'],
            $headSha,
            $forceRefresh,
        );

        return new JsonResponse($result);
    }
}
