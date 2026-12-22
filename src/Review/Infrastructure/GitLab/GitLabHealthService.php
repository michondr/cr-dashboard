<?php

declare(strict_types=1);

namespace App\Review\Infrastructure\GitLab;

use App\Config\RuntimeConfig;
use App\Config\SettingsStore;
use App\Shared\Infrastructure\Persistence\PortableTimestamp;
use Symfony\Component\Mercure\HubInterface;
use Symfony\Component\Mercure\Update;
use Throwable;

use function is_array;
use function is_bool;
use function is_int;
use function is_string;
use function json_decode;
use function json_encode;

/**
 * Tracks GitLab connectivity / VPN reachability with short-lived caching (25s)
 * so periodic 30s browser checks across multiple tabs do not spam GitLab, while
 * worker/cron failures can flip state to unreachable immediately over Mercure.
 */
final class GitLabHealthService
{
    public const CACHE_TTL_SECONDS = 25;
    private const STATE_SETTING_KEY = '_gitlab_health_state';

    public function __construct(
        private readonly GitLabClientInterface $client,
        private readonly RuntimeConfig $config,
        private readonly SettingsStore $settingsStore,
        private readonly HubInterface $hub,
    ) {
    }

    /**
     * @return array{
     *   configured: bool,
     *   reachable: bool,
     *   vpn_down: bool,
     *   auth_error: bool,
     *   status_code: int,
     *   category: string,
     *   error: null|string,
     *   gitlab_url: string,
     *   checked_at: string,
     *   checked_at_epoch: int,
     *   cached: bool
     * }
     */
    public function check(int $now, bool $force = false): array
    {
        $gitlabUrl = $this->config->gitlabUrl();
        if (!$this->config->isConfigured()) {
            return [
                'configured' => false,
                'reachable' => true,
                'vpn_down' => false,
                'auth_error' => false,
                'status_code' => 0,
                'category' => GitLabConnectivityClassifier::CATEGORY_OK,
                'error' => null,
                'gitlab_url' => $gitlabUrl,
                'checked_at' => PortableTimestamp::toIso($now) ?? '',
                'checked_at_epoch' => $now,
                'cached' => false,
            ];
        }

        $previous = $this->loadCachedState();
        if (
            !$force
            && $previous !== null
            && ($now - $previous['checked_at_epoch']) < self::CACHE_TTL_SECONDS
            && $previous['gitlab_url'] === $gitlabUrl
        ) {
            $previous['cached'] = true;

            return $previous;
        }

        $probe = $this->client->rawGet('version');
        $classified = GitLabConnectivityClassifier::classifyResponse($probe['status'], $probe['body']);
        $next = [
            'configured' => true,
            'reachable' => $classified['reachable'],
            'vpn_down' => $classified['vpn_down'],
            'auth_error' => $classified['auth_error'],
            'status_code' => $classified['status_code'],
            'category' => $classified['category'],
            'error' => $classified['error'],
            'gitlab_url' => $gitlabUrl,
            'checked_at' => PortableTimestamp::toIso($now) ?? '',
            'checked_at_epoch' => $now,
            'cached' => false,
        ];

        $this->saveCachedState($next, $now);

        $wasVpnDown = $previous !== null && $previous['vpn_down'];
        if ($next['vpn_down'] !== $wasVpnDown || ($force && !$next['vpn_down'] && $wasVpnDown)) {
            $this->publishHealth($next);
        }

        return $next;
    }

    /**
     * Records an immediate failure observed by the refresh worker, sync, or
     * cron scheduler. Publishes on Mercure `health` immediately when classified
     * as VPN-down.
     *
     * @return array{
     *   reachable: bool,
     *   vpn_down: bool,
     *   auth_error: bool,
     *   status_code: int,
     *   category: string,
     *   error: null|string
     * }
     */
    public function reportFailure(Throwable $e, int $now, string $source = 'worker'): array
    {
        $classified = GitLabConnectivityClassifier::classifyThrowable($e);
        $state = [
            'configured' => $this->config->isConfigured(),
            'reachable' => $classified['reachable'],
            'vpn_down' => $classified['vpn_down'],
            'auth_error' => $classified['auth_error'],
            'status_code' => $classified['status_code'],
            'category' => $classified['category'],
            'error' => $classified['error'],
            'gitlab_url' => $this->config->gitlabUrl(),
            'checked_at' => PortableTimestamp::toIso($now) ?? '',
            'checked_at_epoch' => $now,
            'cached' => false,
        ];

        $this->saveCachedState($state, $now);
        if ($classified['vpn_down'] || $classified['auth_error']) {
            $this->publishHealth($state + ['source' => $source]);
        }

        return $classified;
    }

    /**
     * Clears a prior VPN-down state when a worker/cron call succeeds.
     */
    public function reportSuccess(int $now): void
    {
        $previous = $this->loadCachedState();
        if ($previous === null || (!$previous['vpn_down'] && !$previous['auth_error'])) {
            return;
        }

        $recovered = [
            'configured' => true,
            'reachable' => true,
            'vpn_down' => false,
            'auth_error' => false,
            'status_code' => 200,
            'category' => GitLabConnectivityClassifier::CATEGORY_OK,
            'error' => null,
            'gitlab_url' => $this->config->gitlabUrl(),
            'checked_at' => PortableTimestamp::toIso($now) ?? '',
            'checked_at_epoch' => $now,
            'cached' => false,
        ];
        $this->saveCachedState($recovered, $now);
        $this->publishHealth($recovered);
    }

    /**
     * @return null|array{
     *   configured: bool,
     *   reachable: bool,
     *   vpn_down: bool,
     *   auth_error: bool,
     *   status_code: int,
     *   category: string,
     *   error: null|string,
     *   gitlab_url: string,
     *   checked_at: string,
     *   checked_at_epoch: int,
     *   cached: bool
     * }
     */
    private function loadCachedState(): null|array
    {
        $raw = $this->settingsStore->get(self::STATE_SETTING_KEY);
        if ($raw === null || $raw === '') {
            return null;
        }

        $decoded = json_decode($raw, true);
        if (!is_array($decoded)) {
            return null;
        }

        if (
            !is_bool($decoded['configured'] ?? null)
            || !is_bool($decoded['reachable'] ?? null)
            || !is_bool($decoded['vpn_down'] ?? null)
            || !is_bool($decoded['auth_error'] ?? null)
            || !is_int($decoded['status_code'] ?? null)
            || !is_string($decoded['category'] ?? null)
            || !is_string($decoded['gitlab_url'] ?? null)
            || !is_string($decoded['checked_at'] ?? null)
            || !is_int($decoded['checked_at_epoch'] ?? null)
        ) {
            return null;
        }

        $error = $decoded['error'] ?? null;

        return [
            'configured' => $decoded['configured'],
            'reachable' => $decoded['reachable'],
            'vpn_down' => $decoded['vpn_down'],
            'auth_error' => $decoded['auth_error'],
            'status_code' => $decoded['status_code'],
            'category' => $decoded['category'],
            'error' => is_string($error) ? $error : null,
            'gitlab_url' => $decoded['gitlab_url'],
            'checked_at' => $decoded['checked_at'],
            'checked_at_epoch' => $decoded['checked_at_epoch'],
            'cached' => true,
        ];
    }

    /**
     * @param array<string, mixed> $state
     */
    private function saveCachedState(array $state, int $now): void
    {
        $encoded = json_encode($state);
        if ($encoded !== false) {
            $this->settingsStore->set(self::STATE_SETTING_KEY, $encoded, $now);
        }
    }

    /**
     * @param array<string, mixed> $payload
     */
    private function publishHealth(array $payload): void
    {
        try {
            $this->hub->publish(new Update(
                'health',
                (string) json_encode(['type' => 'health'] + $payload),
            ));
        } catch (Throwable) {
        }
    }
}
