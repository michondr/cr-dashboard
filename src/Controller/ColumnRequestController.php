<?php

declare(strict_types=1);

namespace App\Controller;

use App\Review\Infrastructure\Persistence\ColumnRequestStore;
use InvalidArgumentException;
use Symfony\Component\HttpFoundation\JsonResponse;
use Symfony\Component\HttpFoundation\Request;
use Symfony\Component\Mercure\HubInterface;
use Symfony\Component\Mercure\Update;
use Symfony\Component\Routing\Attribute\Route;
use Throwable;

use function is_array;
use function is_string;
use function json_decode;
use function json_encode;

/**
 * Shared "Request a column" CRUD API + Mercure SSE broadcast on the `system`
 * topic so all online users see open requests in the header immediately.
 */
final class ColumnRequestController
{
    public function __construct(
        private readonly ColumnRequestStore $store,
        private readonly HubInterface $hub,
    ) {
    }

    #[Route('/api/column-requests', name: 'api_column_requests_list', methods: ['GET'])]
    public function list(Request $request): JsonResponse
    {
        $status = $request->query->get('status');
        $filter = is_string($status) && $status !== '' ? $status : null;

        return new JsonResponse([
            'requests' => $this->store->listAll($filter),
            'open_count' => $this->store->openCount(),
        ]);
    }

    #[Route('/api/column-requests', name: 'api_column_requests_create', methods: ['POST'])]
    public function create(Request $request): JsonResponse
    {
        $decoded = json_decode($request->getContent(), true);
        if (!is_array($decoded)) {
            return new JsonResponse(['error' => 'Invalid JSON payload.'], 400);
        }

        $nameRaw = $decoded['column_name'] ?? $decoded['name'] ?? '';
        $descRaw = $decoded['description'] ?? '';
        $byRaw = $decoded['requested_by'] ?? '';

        $columnName = is_string($nameRaw) ? $nameRaw : '';
        $description = is_string($descRaw) ? $descRaw : '';
        $requestedBy = is_string($byRaw) ? $byRaw : '';

        try {
            $created = $this->store->create($columnName, $description, $requestedBy);
        } catch (InvalidArgumentException $e) {
            return new JsonResponse(['error' => $e->getMessage()], 422);
        }

        $openCount = $this->store->openCount();
        $this->publishSystemEvent('created', $openCount, $created);

        return new JsonResponse([
            'request' => $created,
            'open_count' => $openCount,
        ], 201);
    }

    #[Route(
        '/api/column-requests/{id}',
        name: 'api_column_requests_update',
        methods: ['PATCH'],
        requirements: ['id' => '\d+'],
    )]
    public function update(int $id, Request $request): JsonResponse
    {
        $decoded = json_decode($request->getContent(), true);
        if (!is_array($decoded)) {
            return new JsonResponse(['error' => 'Invalid JSON payload.'], 400);
        }

        $status = is_string($decoded['status'] ?? null) ? $decoded['status'] : ColumnRequestStore::STATUS_RESOLVED;

        try {
            $updated = $this->store->updateStatus($id, $status);
        } catch (InvalidArgumentException $e) {
            return new JsonResponse(['error' => $e->getMessage()], 422);
        }

        if ($updated === null) {
            return new JsonResponse(['error' => 'Column request not found.'], 404);
        }

        $openCount = $this->store->openCount();
        $this->publishSystemEvent('updated', $openCount, $updated);

        return new JsonResponse([
            'request' => $updated,
            'open_count' => $openCount,
        ]);
    }

    #[Route(
        '/api/column-requests/{id}',
        name: 'api_column_requests_delete',
        methods: ['DELETE'],
        requirements: ['id' => '\d+'],
    )]
    public function delete(int $id): JsonResponse
    {
        if (!$this->store->delete($id)) {
            return new JsonResponse(['error' => 'Column request not found.'], 404);
        }

        $openCount = $this->store->openCount();
        $this->publishSystemEvent('deleted', $openCount, ['id' => $id]);

        return new JsonResponse([
            'deleted' => true,
            'open_count' => $openCount,
        ]);
    }

    /**
     * @param array<string, mixed> $requestData
     */
    private function publishSystemEvent(string $action, int $openCount, array $requestData): void
    {
        try {
            $this->hub->publish(new Update(
                'system',
                (string) json_encode([
                    'type' => 'column_requests_changed',
                    'action' => $action,
                    'open_count' => $openCount,
                    'request' => $requestData,
                ]),
            ));
        } catch (Throwable) {
        }
    }
}
