<?php

declare(strict_types=1);

namespace App\Controller;

use App\Review\Infrastructure\Mercure\PresenceService;
use App\Review\Infrastructure\Persistence\ActiveWatcherStore;
use Symfony\Component\HttpFoundation\JsonResponse;
use Symfony\Component\HttpFoundation\Request;
use Symfony\Component\Routing\Attribute\Route;

use function array_key_exists;
use function count;
use function is_array;
use function is_numeric;
use function is_scalar;
use function is_string;
use function json_decode;
use function time;
use function trim;

/**
 * Online presence ("N online") and active-watcher heartbeat endpoints.
 *
 * Connected dashboards heartbeat their active reviewer selection to
 * `POST /api/presence/watch` so the background refresh worker can dynamically
 * prioritize queued MRs for currently watching users.
 */
final class PresenceController
{
    public function __construct(
        private readonly PresenceService $presence,
        private readonly null|ActiveWatcherStore $watchers = null,
    ) {
    }

    #[Route('/api/presence', name: 'api_presence', methods: ['GET'])]
    public function presence(): JsonResponse
    {
        $now = time();
        $activeWatchers = $this->watchers?->activeWatchers($now) ?? [];

        return new JsonResponse([
            'online' => $this->presence->onlineCount(),
            'watchers' => count($activeWatchers),
        ]);
    }

    #[Route('/api/presence/watch', name: 'api_presence_watch', methods: ['POST', 'DELETE'])]
    public function watch(Request $request): JsonResponse
    {
        $payload = [];
        $rawContent = $request->getContent();
        if ($rawContent !== '') {
            $decoded = json_decode($rawContent, true);
            if (is_array($decoded)) {
                $payload = $decoded;
            }
        }

        $clientId = is_string($payload['client_id'] ?? null)
            ? trim($payload['client_id'])
            : trim((string) $request->query->get('client_id', ''));

        if ($clientId === '') {
            return new JsonResponse(['ok' => false, 'error' => 'Missing client_id.'], 400);
        }

        $action = is_string($payload['action'] ?? null) ? trim($payload['action']) : '';
        if ($request->isMethod('DELETE') || $action === 'leave') {
            $this->watchers?->remove($clientId);

            return new JsonResponse(['ok' => true, 'status' => 'removed']);
        }

        $userId = null;
        if (
            array_key_exists('user_id', $payload)
            && is_numeric($payload['user_id'])
            && (int) $payload['user_id'] > 0
        ) {
            $userId = (int) $payload['user_id'];
        }
        $username = is_string($payload['username'] ?? null) && trim($payload['username']) !== ''
            ? trim($payload['username'])
            : null;

        $hiddenUsers = [];
        if (is_array($payload['hidden_users'] ?? null)) {
            foreach ($payload['hidden_users'] as $entry) {
                if (is_scalar($entry)) {
                    $val = trim((string) $entry);
                    if ($val !== '') {
                        $hiddenUsers[] = $val;
                    }
                }
            }
        }

        $this->watchers?->heartbeat($clientId, $userId, $username, $hiddenUsers, time());

        return new JsonResponse(['ok' => true, 'status' => 'active']);
    }
}
