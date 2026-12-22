<?php

declare(strict_types=1);

namespace App\Controller;

use App\Config\RuntimeConfig;
use App\Review\Infrastructure\GitLab\GitLabConnectivityClassifier;
use App\Review\Infrastructure\GitLab\GitLabCredentialProbeInterface;
use App\Review\Infrastructure\Persistence\RefreshQueueStore;
use App\Shared\Infrastructure\Persistence\SyncStateStore;
use Symfony\Component\HttpFoundation\JsonResponse;
use Symfony\Component\HttpFoundation\Request;
use Symfony\Component\Routing\Attribute\Route;

use function implode;
use function in_array;
use function is_array;
use function is_string;
use function json_decode;
use function rawurlencode;
use function rtrim;
use function sprintf;
use function time;
use function trim;

/**
 * Shared application configuration endpoints for the Setup Wizard & Settings
 * modal. Never exposes raw shared sync tokens or Slack tokens back to browsers.
 */
final class SettingsController
{
    public function __construct(
        private readonly RuntimeConfig $runtimeConfig,
        private readonly GitLabCredentialProbeInterface $gitlabClient,
        private readonly null|RefreshQueueStore $refreshQueue = null,
        private readonly null|SyncStateStore $syncState = null,
    ) {
    }

    #[Route('/api/settings', name: 'api_settings_get', methods: ['GET'])]
    public function get(): JsonResponse
    {
        return new JsonResponse($this->runtimeConfig->toPublicArray());
    }

    #[Route('/api/settings', name: 'api_settings_put', methods: ['PUT'])]
    public function save(Request $request): JsonResponse
    {
        $payload = $this->decodeJson($request);
        if ($payload === null) {
            return new JsonResponse(['error' => 'Invalid JSON payload.'], 400);
        }

        $wasConfigured = $this->runtimeConfig->isConfigured();
        $this->runtimeConfig->saveFromInput($payload);

        $initialSyncQueued = false;
        if (
            $this->runtimeConfig->isConfigured()
            && $this->refreshQueue !== null
            && !$this->refreshQueue->isActive()
            && (!$wasConfigured || $this->syncState?->get('last_sync') === null)
        ) {
            $this->refreshQueue->requestCycle(time(), null, RefreshQueueStore::MODE_FULL);
            $initialSyncQueued = true;
        }

        return new JsonResponse($this->runtimeConfig->toPublicArray() + [
            'initial_sync_queued' => $initialSyncQueued,
        ]);
    }

    #[Route('/api/settings/test-gitlab', name: 'api_settings_test_gitlab', methods: ['POST'])]
    public function testGitLab(Request $request): JsonResponse
    {
        $payload = $this->decodeJson($request) ?? [];

        $url = is_string($payload['gitlab_url'] ?? null) && trim($payload['gitlab_url']) !== ''
            ? rtrim(trim($payload['gitlab_url']), '/')
            : $this->runtimeConfig->gitlabUrl();
        $group = is_string($payload['gitlab_group'] ?? null) && trim($payload['gitlab_group']) !== ''
            ? trim($payload['gitlab_group'])
            : $this->runtimeConfig->gitlabGroup();
        $token = is_string($payload['gitlab_token'] ?? null) && trim($payload['gitlab_token']) !== ''
            ? trim($payload['gitlab_token'])
            : $this->runtimeConfig->gitlabToken();

        if ($url === '' || $token === '') {
            return new JsonResponse([
                'ok' => false,
                'vpn_down' => false,
                'auth_error' => false,
                'message' => 'GitLab URL and shared sync token are required to test connectivity.',
            ], 400);
        }

        $versionProbe = $this->gitlabClient->probeWithCredentials($url, $token, 'version');
        $classified = GitLabConnectivityClassifier::classifyResponse($versionProbe['status'], $versionProbe['body']);
        if ($versionProbe['status'] < 200 || $versionProbe['status'] >= 300) {
            return new JsonResponse([
                'ok' => false,
                'vpn_down' => $classified['vpn_down'],
                'auth_error' => $classified['auth_error'],
                'status_code' => $classified['status_code'],
                'message' => $classified['error'] ?? 'GitLab probe failed.',
            ]);
        }

        $version = '';
        $decodedVersion = json_decode($versionProbe['body'], true);
        if (is_array($decodedVersion) && is_string($decodedVersion['version'] ?? null)) {
            $version = $decodedVersion['version'];
        }

        if ($group !== '') {
            $groupProbe = $this->gitlabClient->probeWithCredentials(
                $url,
                $token,
                'groups/' . rawurlencode($group),
            );
            $groupClassified = GitLabConnectivityClassifier::classifyResponse(
                $groupProbe['status'],
                $groupProbe['body'],
            );
            if ($groupProbe['status'] < 200 || $groupProbe['status'] >= 300) {
                return new JsonResponse([
                    'ok' => false,
                    'vpn_down' => $groupClassified['vpn_down'],
                    'auth_error' => $groupClassified['auth_error'],
                    'status_code' => $groupClassified['status_code'],
                    'message' => sprintf(
                        'Connected to GitLab%s, but group "%s" check failed (HTTP %d).',
                        $version !== '' ? ' ' . $version : '',
                        $group,
                        $groupProbe['status'],
                    ),
                ]);
            }
        }

        return new JsonResponse([
            'ok' => true,
            'vpn_down' => false,
            'auth_error' => false,
            'version' => $version,
            'message' => sprintf(
                'Connected to GitLab%s%s.',
                $version !== '' ? ' ' . $version : '',
                $group !== '' ? sprintf(' · group "%s" accessible', $group) : '',
            ),
        ]);
    }

    /**
     * Verifies a reviewer's browser-local personal PAT against `/api/v4/user`
     * without ever persisting or logging the PAT on the server.
     */
    #[Route('/api/settings/verify-pat', name: 'api_settings_verify_pat', methods: ['POST'])]
    public function verifyPersonalPat(Request $request): JsonResponse
    {
        $pat = trim((string) $request->headers->get('X-GitLab-Token', ''));
        $url = $this->runtimeConfig->gitlabUrl();

        if ($url === '') {
            return new JsonResponse(['ok' => false, 'message' => 'Configure GitLab Base URL first.'], 400);
        }
        if ($pat === '') {
            return new JsonResponse(['ok' => false, 'message' => 'Missing X-GitLab-Token header.'], 400);
        }

        $probe = $this->gitlabClient->probeWithCredentials($url, $pat, 'user');
        $classified = GitLabConnectivityClassifier::classifyResponse($probe['status'], $probe['body']);
        if ($probe['status'] < 200 || $probe['status'] >= 300) {
            return new JsonResponse([
                'ok' => false,
                'vpn_down' => $classified['vpn_down'],
                'auth_error' => $classified['auth_error'],
                'message' => $classified['error'] ?? 'PAT verification failed.',
            ]);
        }

        $decoded = json_decode($probe['body'], true);
        if (!is_array($decoded)) {
            return new JsonResponse(['ok' => false, 'message' => 'Unexpected response from GitLab /user.']);
        }

        $name = is_string($decoded['name'] ?? null) ? $decoded['name'] : '';
        $username = is_string($decoded['username'] ?? null) ? $decoded['username'] : '';

        // Also inspect PAT scopes via `/personal_access_tokens/self` when supported
        // so read-only PATs (`read_api` / `read_user`) immediately warn that `api`
        // scope is required for posting discussions, approving, and requesting changes.
        $scopes = null;
        $hasWriteScope = null;
        $scopeWarning = false;
        $tokenProbe = $this->gitlabClient->probeWithCredentials($url, $pat, 'personal_access_tokens/self');
        if ($tokenProbe['status'] >= 200 && $tokenProbe['status'] < 300) {
            $tokenDecoded = json_decode($tokenProbe['body'], true);
            if (is_array($tokenDecoded) && is_array($tokenDecoded['scopes'] ?? null)) {
                $parsedScopes = [];
                foreach ($tokenDecoded['scopes'] as $scope) {
                    if (is_string($scope) && trim($scope) !== '') {
                        $parsedScopes[] = trim($scope);
                    }
                }
                $scopes = $parsedScopes;
                $hasWriteScope = in_array('api', $parsedScopes, true);
                $scopeWarning = !$hasWriteScope;
            }
        }

        if ($scopes !== null) {
            $scopeList = $scopes !== [] ? implode(', ', $scopes) : 'none';
            $message = $hasWriteScope === true
                ? sprintf('Verified as %s (@%s) — scopes: %s (write access OK).', $name, $username, $scopeList)
                : sprintf(
                    'Verified as %s (@%s) — scopes: %s '
                    . '(warning: "api" scope required to post discussions, approve, or request changes).',
                    $name,
                    $username,
                    $scopeList,
                );
        } else {
            $message = sprintf('Verified as %s (@%s).', $name, $username);
        }

        return new JsonResponse([
            'ok' => true,
            'user' => [
                'id' => $decoded['id'] ?? null,
                'name' => $name,
                'username' => $username,
            ],
            'scopes' => $scopes,
            'has_write_scope' => $hasWriteScope,
            'scope_warning' => $scopeWarning,
            'message' => $message,
        ]);
    }

    /**
     * @return null|array<string, mixed>
     */
    private function decodeJson(Request $request): null|array
    {
        $content = $request->getContent();
        if (trim($content) === '') {
            return [];
        }

        $decoded = json_decode($content, true);
        if (!is_array($decoded)) {
            return null;
        }
        /** @var array<string, mixed> $decoded */

        return $decoded;
    }
}
