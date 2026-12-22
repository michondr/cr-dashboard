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
use function is_bool;
use function is_int;
use function is_numeric;
use function is_string;
use function json_decode;
use function max;
use function mb_substr;
use function sprintf;
use function str_replace;
use function time;
use function trim;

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

    #[Route('/api/toggl/metadata', name: 'api_toggl_metadata', methods: ['GET'])]
    #[Route('/api/toggl/me', name: 'api_toggl_me', methods: ['GET'])]
    public function metadata(Request $request): JsonResponse
    {
        $token = trim((string) $request->headers->get('X-Toggl-Token', ''));
        if ($token === '') {
            return new JsonResponse([
                'ok' => false,
                'error' => 'Toggl API token required via X-Toggl-Token header.',
            ], 401);
        }

        $this->activityPublisher?->recordCall(ApiCallActivityPublisher::SERVICE_TOGGL, 'metadata');
        $response = $this->togglClient->fetchMeWithRelatedData($token);
        if ($response['status'] < 200 || $response['status'] >= 300) {
            return new JsonResponse([
                'ok' => false,
                'status_code' => $response['status'],
                'error' => $this->formatUpstreamError(
                    $response['status'],
                    $response['body'],
                    $token,
                    'Failed to load Toggl workspaces & projects.',
                ),
            ], $this->mapUpstreamStatus($response['status']));
        }

        $decoded = json_decode($response['body'], true);
        if (!is_array($decoded)) {
            return new JsonResponse([
                'ok' => false,
                'error' => 'Unexpected response from Toggl Track API.',
            ], 502);
        }

        $workspaces = [];
        if (is_array($decoded['workspaces'] ?? null)) {
            foreach ($decoded['workspaces'] as $ws) {
                if (!is_array($ws) || !is_numeric($ws['id'] ?? null)) {
                    continue;
                }
                $workspaces[] = [
                    'id' => (int) $ws['id'],
                    'name' => is_string($ws['name'] ?? null) ? $ws['name'] : ('Workspace ' . (int) $ws['id']),
                ];
            }
        }

        $projects = [];
        if (is_array($decoded['projects'] ?? null)) {
            foreach ($decoded['projects'] as $proj) {
                if (!is_array($proj) || !is_numeric($proj['id'] ?? null)) {
                    continue;
                }
                $active = is_bool($proj['active'] ?? null) ? $proj['active'] : true;
                $wsId = is_numeric($proj['workspace_id'] ?? null)
                    ? (int) $proj['workspace_id']
                    : (is_numeric($proj['wid'] ?? null) ? (int) $proj['wid'] : 0);
                $projects[] = [
                    'id' => (int) $proj['id'],
                    'workspace_id' => $wsId,
                    'name' => is_string($proj['name'] ?? null) ? $proj['name'] : ('Project ' . (int) $proj['id']),
                    'active' => $active,
                ];
            }
        }

        $tags = [];
        if (is_array($decoded['tags'] ?? null)) {
            foreach ($decoded['tags'] as $tag) {
                if (!is_array($tag) || !is_string($tag['name'] ?? null) || trim($tag['name']) === '') {
                    continue;
                }
                $tags[] = [
                    'id' => is_numeric($tag['id'] ?? null) ? (int) $tag['id'] : 0,
                    'workspace_id' => is_numeric($tag['workspace_id'] ?? null) ? (int) $tag['workspace_id'] : 0,
                    'name' => trim($tag['name']),
                ];
            }
        }

        $defaultWsId = is_numeric($decoded['default_workspace_id'] ?? null)
            ? (int) $decoded['default_workspace_id']
            : ($workspaces[0]['id'] ?? null);

        return new JsonResponse([
            'ok' => true,
            'default_workspace_id' => $defaultWsId,
            'workspaces' => $workspaces,
            'projects' => $projects,
            'tags' => $tags,
        ]);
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
                'error' => $this->formatUpstreamError(
                    $response['status'],
                    $response['body'],
                    $token,
                    'Failed to fetch Toggl workspaces.',
                ),
            ], $this->mapUpstreamStatus($response['status']));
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
            return new JsonResponse([
                'ok' => false,
                'error' => 'A valid numeric Toggl workspace_id is required. '
                    . 'Load your workspaces in Settings → Toggl & Templates.',
            ], 400);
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
            : gmdate('Y-m-d\TH:i:s\Z', time() - $durationSeconds);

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

        // Only send numeric project_id when explicitly set and > 0 (never 0 or string name).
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
                'error' => $this->formatUpstreamError(
                    $response['status'],
                    $response['body'],
                    $token,
                    'Toggl Track API rejected the time entry.',
                ),
            ], $this->mapUpstreamStatus($response['status']));
        }

        $decoded = json_decode($response['body'], true);

        return new JsonResponse([
            'ok' => true,
            'duration_minutes' => $durationMinutes,
            'duration_seconds' => $durationSeconds,
            'entry' => is_array($decoded) ? $decoded : null,
        ], 201);
    }

    private function mapUpstreamStatus(int $status): int
    {
        return $status >= 400 && $status <= 499 ? $status : 502;
    }

    private function formatUpstreamError(int $status, string $body, string $token, string $fallback): string
    {
        $detail = '';
        $trimmed = trim($body);
        if ($trimmed !== '') {
            $decoded = json_decode($trimmed, true);
            if (is_array($decoded)) {
                $candidate = $decoded['message'] ?? $decoded['error'] ?? $decoded['detail'] ?? '';
                $detail = is_string($candidate) ? trim($candidate) : $trimmed;
            } else {
                $detail = trim($trimmed, "\" \t\n\r");
            }
        }

        if ($token !== '' && $detail !== '') {
            $detail = str_replace($token, '[REDACTED]', $detail);
        }
        if ($detail !== '') {
            $detail = mb_substr($detail, 0, 220);
        }

        if ($status === 401 || $status === 403) {
            $hint = $status === 403
                ? ' Check that your Toggl API token is valid and your selected workspace/project ID '
                    . 'belongs to your account.'
                : ' Check your Toggl API token in Settings → Toggl & Templates.';
            if ($detail !== '') {
                return sprintf('Toggl Track API error (HTTP %d): %s.%s', $status, $detail, $hint);
            }

            return sprintf('%s (HTTP %d).%s', $fallback, $status, $hint);
        }

        if ($detail !== '') {
            return sprintf('Toggl Track API error (HTTP %d): %s', $status, $detail);
        }

        return sprintf('%s (HTTP %d)', $fallback, $status);
    }
}
