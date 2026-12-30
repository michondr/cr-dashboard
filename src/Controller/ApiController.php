<?php

declare(strict_types=1);

namespace App\Controller;

use App\Metrics\Buckets;
use App\ReadModel\ApiBuilder;
use App\ReadModel\Dataset;
use Symfony\Component\HttpFoundation\JsonResponse;
use Symfony\Component\HttpFoundation\Request;
use Symfony\Component\Routing\Attribute\Route;

use function ctype_digit;
use function in_array;
use function is_string;
use function strtolower;
use function time;
use function trim;

final class ApiController
{
    public function __construct(private readonly ApiBuilder $apiBuilder)
    {
    }

    #[Route('/api/data', name: 'api_data', methods: ['GET'])]
    public function data(Request $request): JsonResponse
    {
        $granularity = $this->resolveGranularity($request);
        $user = $this->resolveUser($request);
        $excludeUsers = Dataset::parseExcludeUsersParam($request->query->get('exclude_users'));
        $includeStale = $this->resolveIncludeStale($request);
        $now = time();

        // Freshness is driven by the SSE refresh worker (POST /api/refresh)
        // and the cron syncs; the web process never spawns a sync itself.
        return new JsonResponse($this->apiBuilder->build($granularity, $now, $user, $excludeUsers, $includeStale));
    }

    #[Route('/api/users', name: 'api_users', methods: ['GET'])]
    public function users(): JsonResponse
    {
        return new JsonResponse(['users' => $this->apiBuilder->buildAllUsers()]);
    }

    #[Route('/api/mr/by-iid/{iid}', name: 'api_mr_by_iid', methods: ['GET'], requirements: ['iid' => '\d+'])]
    public function mrByIid(Request $request, int $iid): JsonResponse
    {
        $excludeUsers = Dataset::parseExcludeUsersParam($request->query->get('exclude_users'));
        $rawProject = $request->query->get('project');
        $projectId = is_string($rawProject) && $rawProject !== '' && ctype_digit($rawProject) && (int) $rawProject > 0
            ? (int) $rawProject
            : null;

        $mr = $this->apiBuilder->buildMrByIid(
            $iid,
            time(),
            $projectId,
            $this->resolveUser($request),
            $excludeUsers,
        );

        return new JsonResponse(['mr' => $mr], $mr === null ? 404 : 200);
    }

    /**
     * Single-MR payload for SSE-driven row patches: same shape as one element
     * of `mrs` in `/api/data`, without the metrics/users/meta overhead. 404
     * (with `mr: null`) when the MR is not cached, no longer open, or hidden
     * by the optional `?user=` / `?exclude_users=` / stale filters — the
     * frontend treats that as "remove the row".
     */
    #[Route('/api/mr/{id}', name: 'api_mr', methods: ['GET'], requirements: ['id' => '\d+'])]
    public function mr(Request $request, int $id): JsonResponse
    {
        $excludeUsers = Dataset::parseExcludeUsersParam($request->query->get('exclude_users'));
        $includeStale = $this->resolveIncludeStale($request);
        $mr = $this->apiBuilder->buildMr($id, time(), $this->resolveUser($request), $excludeUsers, $includeStale);

        return new JsonResponse(['mr' => $mr], $mr === null ? 404 : 200);
    }

    private function resolveGranularity(Request $request): string
    {
        $bucket = (string) $request->query->get('bucket', Buckets::DAY);

        return in_array($bucket, [Buckets::WEEK, Buckets::DAY, Buckets::HOUR], true)
            ? $bucket
            : Buckets::DAY;
    }

    /**
     * Optional `?user=<id>` "my view" filter for the MR list. Null when absent
     * or not a positive integer.
     */
    private function resolveUser(Request $request): null|int
    {
        $raw = $request->query->get('user');
        if (!is_string($raw) || $raw === '' || !ctype_digit($raw)) {
            return null;
        }

        $id = (int) $raw;

        return $id > 0 ? $id : null;
    }

    private function resolveIncludeStale(Request $request): bool
    {
        $raw = $request->query->get('include_stale');

        return is_string($raw) && in_array(strtolower(trim($raw)), ['1', 'true', 'yes'], true);
    }
}
