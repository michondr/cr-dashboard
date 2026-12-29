<?php

declare(strict_types=1);

namespace App\Config;

use App\Metrics\JiraTicket;

use function array_filter;
use function array_key_exists;
use function array_map;
use function array_values;
use function explode;
use function implode;
use function is_bool;
use function is_float;
use function is_int;
use function is_numeric;
use function is_string;
use function max;
use function min;
use function rtrim;
use function trim;

/**
 * Resolves live application settings by layering DB-stored `app_settings`
 * overrides on top of `.env` (`AppConfig`) defaults. Never returns raw secrets
 * to API consumers; exposes only masked previews and booleans for the browser.
 */
final class RuntimeConfig
{
    public const KEY_GITLAB_URL = 'gitlab_url';
    public const KEY_GITLAB_GROUP = 'gitlab_group';
    public const KEY_GITLAB_TOKEN_ENC = 'gitlab_token_enc';
    public const KEY_GITLAB_PROJECTS = 'gitlab_projects';
    public const KEY_GITLAB_RPS = 'gitlab_rps';
    public const KEY_REQUIRED_APPROVALS = 'required_approvals';
    public const KEY_JIRA_URL = 'jira_url';
    public const KEY_SLACK_TOKEN_ENC = 'slack_token_enc';
    public const KEY_SLACK_CHANNEL = 'slack_channel';
    public const KEY_APP_URL = 'app_url';
    public const KEY_SETUP_COMPLETED = 'setup_completed';

    public function __construct(
        private readonly AppConfig $envConfig,
        private readonly SettingsStore $store,
        private readonly SecretCipher $cipher,
    ) {
    }

    public function gitlabUrl(): string
    {
        $raw = $this->store->get(self::KEY_GITLAB_URL);
        $value = $raw !== null && trim($raw) !== '' ? trim($raw) : trim($this->envConfig->gitlabUrl);

        return rtrim($value, '/');
    }

    public function gitlabGroup(): string
    {
        $raw = $this->store->get(self::KEY_GITLAB_GROUP);

        return $raw !== null && trim($raw) !== '' ? trim($raw) : trim($this->envConfig->gitlabGroup);
    }

    public function gitlabToken(): string
    {
        $stored = $this->store->get(self::KEY_GITLAB_TOKEN_ENC);
        if ($stored !== null && $stored !== '') {
            $decrypted = $this->cipher->decrypt($stored);
            if ($decrypted !== '') {
                return $decrypted;
            }
        }

        return trim($this->envConfig->gitlabToken);
    }

    public function gitlabRps(): float
    {
        $raw = $this->store->get(self::KEY_GITLAB_RPS);
        if ($raw !== null && is_numeric($raw)) {
            return max(0.5, min(50.0, (float) $raw));
        }

        return $this->envConfig->gitlabRps;
    }

    /**
     * @return list<string>
     */
    public function gitlabProjects(): array
    {
        $raw = $this->store->get(self::KEY_GITLAB_PROJECTS);
        if ($raw !== null) {
            return array_values(array_filter(
                array_map(static fn (string $item): string => trim($item), explode(',', $raw)),
                static fn (string $item): bool => $item !== '',
            ));
        }

        return $this->envConfig->gitlabProjects;
    }

    public function requiredApprovals(): int
    {
        $raw = $this->store->get(self::KEY_REQUIRED_APPROVALS);
        if ($raw !== null && is_numeric($raw)) {
            return max(1, min(10, (int) $raw));
        }

        return $this->envConfig->requiredApprovals;
    }

    public function jiraUrl(): string
    {
        $raw = $this->store->get(self::KEY_JIRA_URL);

        return JiraTicket::normalizeBrowseBaseUrl($raw !== null ? $raw : $this->envConfig->jiraUrl);
    }

    public function slackToken(): string
    {
        $stored = $this->store->get(self::KEY_SLACK_TOKEN_ENC);
        if ($stored !== null && $stored !== '') {
            $decrypted = $this->cipher->decrypt($stored);
            if ($decrypted !== '') {
                return $decrypted;
            }
        }

        return trim($this->envConfig->slackToken);
    }

    public function slackChannel(): string
    {
        $raw = $this->store->get(self::KEY_SLACK_CHANNEL);

        return $raw !== null ? trim($raw) : trim($this->envConfig->slackChannel);
    }

    public function appUrl(): string
    {
        $raw = $this->store->get(self::KEY_APP_URL);

        return $raw !== null ? trim($raw) : trim($this->envConfig->appUrl);
    }

    public function retentionDays(): int
    {
        return $this->envConfig->retentionDays;
    }

    public function isConfigured(): bool
    {
        return $this->gitlabUrl() !== ''
            && $this->gitlabGroup() !== ''
            && $this->gitlabToken() !== '';
    }

    public function isSetupCompleted(): bool
    {
        $raw = $this->store->get(self::KEY_SETUP_COMPLETED);
        if ($raw !== null) {
            return $raw === '1';
        }

        return $this->isConfigured();
    }

    /**
     * Safe public view of settings for `GET /api/settings`. Raw secrets are
     * strictly omitted; only `has_*` booleans and masked previews are returned.
     *
     * @return array{
     *   configured: bool,
     *   setup_completed: bool,
     *   gitlab_url: string,
     *   gitlab_group: string,
     *   gitlab_projects: string,
     *   gitlab_rps: float,
     *   required_approvals: int,
     *   jira_url: string,
     *   app_url: string,
     *   slack_channel: string,
     *   has_sync_token: bool,
     *   sync_token_preview: string,
     *   token_source: string,
     *   has_slack_token: bool,
     *   slack_token_preview: string
     * }
     */
    public function toPublicArray(): array
    {
        $dbToken = $this->store->get(self::KEY_GITLAB_TOKEN_ENC);
        $hasDbToken = $dbToken !== null && $dbToken !== '' && $this->cipher->decrypt($dbToken) !== '';
        $effectiveToken = $this->gitlabToken();
        $tokenSource = $hasDbToken ? 'db' : ($effectiveToken !== '' ? 'env' : 'none');

        $effectiveSlack = $this->slackToken();

        return [
            'configured' => $this->isConfigured(),
            'setup_completed' => $this->isSetupCompleted(),
            'gitlab_url' => $this->gitlabUrl(),
            'gitlab_group' => $this->gitlabGroup(),
            'gitlab_projects' => implode(', ', $this->gitlabProjects()),
            'gitlab_rps' => $this->gitlabRps(),
            'required_approvals' => $this->requiredApprovals(),
            'jira_url' => $this->jiraUrl(),
            'app_url' => $this->appUrl(),
            'slack_channel' => $this->slackChannel(),
            'has_sync_token' => $effectiveToken !== '',
            'sync_token_preview' => SecretCipher::mask($effectiveToken),
            'token_source' => $tokenSource,
            'has_slack_token' => $effectiveSlack !== '',
            'slack_token_preview' => SecretCipher::mask($effectiveSlack),
        ];
    }

    /**
     * Persists updated shared settings to `app_settings`. Passing an empty
     * `gitlab_token` leaves an existing token untouched unless
     * `clear_sync_token` is explicitly true.
     *
     * @param array<string, mixed> $input
     */
    public function saveFromInput(array $input, null|int $now = null): void
    {
        $updates = [];

        if ($this->hasKey($input, 'gitlab_url')) {
            $updates[self::KEY_GITLAB_URL] = rtrim(trim($this->toString($input['gitlab_url'])), '/');
        }
        if ($this->hasKey($input, 'gitlab_group')) {
            $updates[self::KEY_GITLAB_GROUP] = trim($this->toString($input['gitlab_group']));
        }
        if ($this->hasKey($input, 'gitlab_projects')) {
            $updates[self::KEY_GITLAB_PROJECTS] = trim($this->toString($input['gitlab_projects']));
        }
        if ($this->hasKey($input, 'gitlab_rps') && is_numeric($input['gitlab_rps'])) {
            $rps = max(0.5, min(50.0, (float) $input['gitlab_rps']));
            $updates[self::KEY_GITLAB_RPS] = (string) $rps;
        }
        if ($this->hasKey($input, 'required_approvals') && is_numeric($input['required_approvals'])) {
            $req = max(1, min(10, (int) $input['required_approvals']));
            $updates[self::KEY_REQUIRED_APPROVALS] = (string) $req;
        }
        if ($this->hasKey($input, 'jira_url')) {
            $updates[self::KEY_JIRA_URL] = JiraTicket::normalizeBrowseBaseUrl($this->toString($input['jira_url']));
        }
        if ($this->hasKey($input, 'app_url')) {
            $updates[self::KEY_APP_URL] = trim($this->toString($input['app_url']));
        }
        if ($this->hasKey($input, 'slack_channel')) {
            $updates[self::KEY_SLACK_CHANNEL] = trim($this->toString($input['slack_channel']));
        }

        if (($input['clear_sync_token'] ?? false) === true) {
            $this->store->delete(self::KEY_GITLAB_TOKEN_ENC);
        } elseif ($this->hasKey($input, 'gitlab_token')) {
            $token = trim($this->toString($input['gitlab_token']));
            if ($token !== '') {
                $updates[self::KEY_GITLAB_TOKEN_ENC] = $this->cipher->encrypt($token);
            }
        }

        if (($input['clear_slack_token'] ?? false) === true) {
            $this->store->delete(self::KEY_SLACK_TOKEN_ENC);
        } elseif ($this->hasKey($input, 'slack_token')) {
            $slackToken = trim($this->toString($input['slack_token']));
            if ($slackToken !== '') {
                $updates[self::KEY_SLACK_TOKEN_ENC] = $this->cipher->encrypt($slackToken);
            }
        }

        if ($updates !== []) {
            $this->store->setMany($updates, $now);
        }

        if ($this->hasKey($input, 'setup_completed')) {
            $completed = is_bool($input['setup_completed'])
                ? $input['setup_completed']
                : (bool) $input['setup_completed'];
            $this->store->set(
                self::KEY_SETUP_COMPLETED,
                $completed ? '1' : '0',
                $now,
            );
        } elseif ($this->isConfigured()) {
            $this->store->set(self::KEY_SETUP_COMPLETED, '1', $now);
        }
    }

    /**
     * @param array<string, mixed> $array
     */
    private function hasKey(array $array, string $key): bool
    {
        return array_key_exists($key, $array) && $array[$key] !== null;
    }

    private function toString(mixed $value): string
    {
        if (is_string($value)) {
            return $value;
        }
        if (is_int($value) || is_float($value)) {
            return (string) $value;
        }

        return '';
    }
}
