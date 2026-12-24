<?php

declare(strict_types=1);

namespace App\Controller;

use App\Review\Infrastructure\Persistence\RefreshQueueStore;
use Symfony\Component\HttpFoundation\JsonResponse;
use Symfony\Component\HttpFoundation\Request;
use Symfony\Component\Routing\Attribute\Route;

use function ctype_digit;
use function explode;
use function is_array;
use function is_scalar;
use function is_string;
use function json_decode;
use function strtolower;
use function time;
use function trim;

/**
 * Enqueues a refresh cycle for the SSE live-refresh worker
 * (App\Review\Application\Refresh\RefreshWorker). Identity is the existing
 * "My view" user-filter selection, no auth.
 */
final class RefreshController
{
    public function __construct(private readonly RefreshQueueStore $queue)
    {
    }

    #[Route('/api/refresh', name: 'api_refresh', methods: ['POST'])]
    public function refresh(Request $request): JsonResponse
    {
        $now = time();
        $mode = $this->resolveMode($request);
        $excludeUsers = $this->resolveExcludeUsers($request);
        $result = $this->queue->requestCycle($now, $this->resolveUser($request), $mode, $excludeUsers);

        return new JsonResponse([
            'accepted' => $result['accepted'],
            'reason' => $result['reason'],
            'mode' => $result['mode'],
        ], 202);
    }

    #[Route('/api/refresh', name: 'api_refresh_status', methods: ['GET'])]
    public function status(): JsonResponse
    {
        return new JsonResponse($this->queue->status());
    }

    private function resolveMode(Request $request): string
    {
        $raw = $request->query->get('mode');
        if (!is_string($raw) || $raw === '') {
            $content = $request->getContent();
            if ($content !== '') {
                $decoded = json_decode($content, true);
                if (is_array($decoded) && is_string($decoded['mode'] ?? null)) {
                    $raw = $decoded['mode'];
                }
            }
        }

        if (is_string($raw) && strtolower($raw) === RefreshQueueStore::MODE_FULL) {
            return RefreshQueueStore::MODE_FULL;
        }

        return RefreshQueueStore::MODE_INCREMENTAL;
    }

    private function resolveUser(Request $request): null|int
    {
        $raw = $request->query->get('user');
        if (!is_string($raw) || $raw === '' || !ctype_digit($raw)) {
            return null;
        }

        $id = (int) $raw;

        return $id > 0 ? $id : null;
    }

    /**
     * @return list<string>
     */
    private function resolveExcludeUsers(Request $request): array
    {
        $raw = $request->query->get('exclude_users');
        $items = [];
        if (is_string($raw) && trim($raw) !== '') {
            foreach (explode(',', $raw) as $part) {
                $val = trim($part);
                if ($val !== '') {
                    $items[] = $val;
                }
            }
        }

        $content = $request->getContent();
        if ($items === [] && $content !== '') {
            $decoded = json_decode($content, true);
            if (is_array($decoded)) {
                $bodyExcludes = $decoded['exclude_users'] ?? null;
                if (is_array($bodyExcludes)) {
                    foreach ($bodyExcludes as $entry) {
                        if (is_scalar($entry) && trim((string) $entry) !== '') {
                            $items[] = trim((string) $entry);
                        }
                    }
                } elseif (is_string($bodyExcludes) && trim($bodyExcludes) !== '') {
                    foreach (explode(',', $bodyExcludes) as $part) {
                        if (trim($part) !== '') {
                            $items[] = trim($part);
                        }
                    }
                }
            }
        }

        return $items;
    }
}
