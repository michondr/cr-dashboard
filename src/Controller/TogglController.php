<?php

declare(strict_types=1);

namespace App\Controller;

use App\Review\Infrastructure\Mercure\ApiCallActivityPublisher;
use App\Review\Infrastructure\Toggl\TogglClientInterface;
use Symfony\Component\HttpFoundation\JsonResponse;
use Symfony\Component\HttpFoundation\Request;
use Symfony\Component\Routing\Attribute\Route;

use function array_filter;
use function array_map;
use function array_values;
use function ceil;
use function explode;
use function gmdate;
use function is_array;
use function is_int;
use function is_numeric;
use function is_string;
use function json_decode;
use function max;
use function time;
use function trim;

use const DATE_ATOM;

/**
 * Toggl Track API v9 proxy using caller's `X-Toggl-Token` header.
 * Never persists the user's Toggl API token in the shared DB.
 */
final class TogglController
{
    public function __construct(
        private readonly TogglClientInterface $togglClient,
        private readonly null|ApiCallActivityPublisher $activityPublisher = null,
    ) {
    }

    /**
     * Rounds elapsed review seconds to billable minutes: `max(15, ceil(elapsed / 60))`.
     */
    public static function roundBillableMinutes(int $elapsedSeconds): int
    {
        $minutes = (int) ceil(max(1, $elapsedSeconds) / 60);

        return max(15, $minutes);
    }

    #[Route('/api/toggl/workspaces', name: 'api_toggl_workspaces', methods: ['GET'])]
    public function workspaces(Request $request): JsonResponse
    {
        $token = trim((string) $request->headers->get('X-Toggl-Token', ''));
        if ($token === '') {
            return new JsonResponse([
                'ok' => false,
                'error' => 'Toggl API token required via X-Toggl-Token header.',
            ], 401);
        }

        $this->activityPublisher?->recordCall(ApiCallActivityPublisher::SERVICE_TOGGL, 'workspaces');
        $response = $this->togglClient->fetchWorkspaces($token);
        if ($response['status'] < 200 || $response['status'] >= 300) {
            return new JsonResponse([
                'ok' => false,
                'status_code' => $response['status'],
                'error' => 'Failed to fetch Toggl workspaces.',
            ], $response['status'] >= 400 && $response['status'] <= 499 ? $response['status'] : 502);
        }

        $decoded = json_decode($response['body'], true);

        return new JsonResponse([
            'ok' => true,
            'workspaces' => is_array($decoded) ? $decoded : [],
        ]);
    }

    #[Route('/api/toggl/time-entries', name: 'api_toggl_time_entries', methods: ['POST'])]
    public function createTimeEntry(Request $request): JsonResponse
    {
        $token = trim((string) $request->headers->get('X-Toggl-Token', ''));
        if ($token === '') {
            return new JsonResponse([
                'ok' => false,
                'error' => 'Toggl API token required via X-Toggl-Token header.',
            ], 401);
        }

        $content = trim($request->getContent());
        $input = $content === '' ? [] : json_decode($content, true);
        if (!is_array($input)) {
            return new JsonResponse(['ok' => false, 'error' => 'Invalid JSON payload.'], 400);
        }

        $description = is_string($input['description'] ?? null) ? trim($input['description']) : '';
        if ($description === '') {
            return new JsonResponse(['ok' => false, 'error' => 'Description is required.'], 400);
        }

        $workspaceId = is_numeric($input['workspace_id'] ?? null) ? (int) $input['workspace_id'] : 0;
        if ($workspaceId <= 0) {
            return new JsonResponse(['ok' => false, 'error' => 'A positive numeric workspace_id is required.'], 400);
        }

        // Support explicit edited duration_minutes, or compute via max(15, ceil(elapsed_seconds/60))
        if (is_numeric($input['duration_minutes'] ?? null) && (int) $input['duration_minutes'] > 0) {
            $durationMinutes = (int) $input['duration_minutes'];
        } elseif (is_numeric($input['elapsed_seconds'] ?? null)) {
            $durationMinutes = self::roundBillableMinutes((int) $input['elapsed_seconds']);
        } else {
            $durationMinutes = 15;
        }
        $durationSeconds = $durationMinutes * 60;

        $startIso = is_string($input['start'] ?? null) && trim($input['start']) !== ''
            ? trim($input['start'])
            : gmdate(DATE_ATOM, time() - $durationSeconds);

        $tags = [];
        if (is_array($input['tags'] ?? null)) {
            foreach ($input['tags'] as $tag) {
                if (is_string($tag) && trim($tag) !== '') {
                    $tags[] = trim($tag);
                }
            }
        } elseif (is_string($input['tags'] ?? null) && trim($input['tags']) !== '') {
            $tags = array_values(array_filter(
                array_map(static fn (string $t): string => trim($t), explode(',', $input['tags'])),
                static fn (string $t): bool => $t !== '',
            ));
        }

        $togglPayload = [
            'created_with' => 'cr-dashboard',
            'description' => $description,
            'workspace_id' => $workspaceId,
            'start' => $startIso,
            'duration' => $durationSeconds,
            'tags' => $tags,
        ];

        if (is_int($input['project_id'] ?? null) && $input['project_id'] > 0) {
            $togglPayload['project_id'] = $input['project_id'];
        } elseif (is_numeric($input['project_id'] ?? null) && (int) $input['project_id'] > 0) {
            $togglPayload['project_id'] = (int) $input['project_id'];
        }

        $this->activityPublisher?->recordCall(ApiCallActivityPublisher::SERVICE_TOGGL, 'time_entries');
        $response = $this->togglClient->createTimeEntry($token, $workspaceId, $togglPayload);
        if ($response['status'] < 200 || $response['status'] >= 300) {
            return new JsonResponse([
                'ok' => false,
                'status_code' => $response['status'],
                'error' => 'Toggl Track API rejected the time entry.',
            ], $response['status'] >= 400 && $response['status'] <= 499 ? $response['status'] : 502);
        }

        $decoded = json_decode($response['body'], true);

        return new JsonResponse([
            'ok' => true,
            'duration_minutes' => $durationMinutes,
            'duration_seconds' => $durationSeconds,
            'entry' => is_array($decoded) ? $decoded : null,
        ], 201);
    }
}
