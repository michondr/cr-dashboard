<?php

declare(strict_types=1);

namespace App\Controller;

use App\Review\Infrastructure\GitLab\GitLabHealthService;
use Symfony\Component\HttpFoundation\JsonResponse;
use Symfony\Component\HttpFoundation\Request;
use Symfony\Component\Routing\Attribute\Route;

use function time;

/**
 * GitLab reachability / VPN healthcheck endpoints.
 *
 * `GET /api/health/gitlab` serves a briefly-cached probe (25s TTL) so periodic
 * ~30s checks from many open tabs do not spam GitLab.
 * `POST /api/health/gitlab/retry` forces an immediate fresh probe for the
 * VPN-down modal's "Retry now" button.
 */
final class HealthController
{
    public function __construct(private readonly GitLabHealthService $healthService)
    {
    }

    #[Route('/api/health/gitlab', name: 'api_health_gitlab', methods: ['GET'])]
    public function gitlab(Request $request): JsonResponse
    {
        $force = $request->query->get('force') === '1';

        return new JsonResponse($this->healthService->check(time(), $force));
    }

    #[Route('/api/health/gitlab/retry', name: 'api_health_gitlab_retry', methods: ['POST'])]
    public function retry(): JsonResponse
    {
        return new JsonResponse($this->healthService->check(time(), true));
    }
}
