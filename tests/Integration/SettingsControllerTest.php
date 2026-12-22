<?php

declare(strict_types=1);

namespace App\Tests\Integration;

use App\Config\AppConfig;
use App\Config\RuntimeConfig;
use App\Config\SecretCipher;
use App\Config\SettingsStore;
use App\Kernel;
use App\Shared\Infrastructure\Persistence\ConnectionFactory;
use App\Tests\Support\TestAppConfig;
use App\Tests\Support\TestSchema;
use Doctrine\DBAL\Connection;
use PHPUnit\Framework\TestCase;
use Symfony\Component\HttpFoundation\Request;

use function json_decode;
use function json_encode;

final class SettingsControllerTest extends TestCase
{
    private AppConfig $config;
    private Connection $connection;

    protected function setUp(): void
    {
        $this->config = TestAppConfig::create(null, [
            'gitlabUrl' => '',
            'gitlabGroup' => '',
            'gitlabToken' => '',
        ]);
        TestSchema::migrate($this->config);
        $this->connection = (new ConnectionFactory($this->config))->create();
    }

    public function testRuntimeConfigReportsUnconfiguredThenEncryptsAndMasksSecrets(): void
    {
        $store = new SettingsStore($this->connection);
        $cipher = new SecretCipher('unit-test-app-secret');
        $runtime = new RuntimeConfig($this->config, $store, $cipher);

        self::assertFalse($runtime->isConfigured());
        $initial = $runtime->toPublicArray();
        self::assertFalse($initial['configured']);
        self::assertFalse($initial['has_sync_token']);
        self::assertSame('', $initial['sync_token_preview']);

        $rawSecret = 'glpat-super-secret-token-9876';
        $runtime->saveFromInput([
            'gitlab_url' => 'https://gitlab.internal/',
            'gitlab_group' => 'platform/team',
            'gitlab_token' => $rawSecret,
            'gitlab_rps' => 12,
            'required_approvals' => 3,
            'jira_url' => 'https://jira.internal/browse/',
        ], 1_700_000_000);

        self::assertTrue($runtime->isConfigured());
        self::assertSame('https://gitlab.internal', $runtime->gitlabUrl());
        self::assertSame('platform/team', $runtime->gitlabGroup());
        self::assertSame($rawSecret, $runtime->gitlabToken());
        self::assertSame(12.0, $runtime->gitlabRps());
        self::assertSame(3, $runtime->requiredApprovals());

        // Raw secret must be encrypted at rest in app_settings.
        $storedCiphertext = $store->get(RuntimeConfig::KEY_GITLAB_TOKEN_ENC);
        self::assertNotNull($storedCiphertext);
        self::assertStringStartsWith('enc:v1:', $storedCiphertext);
        self::assertStringNotContainsString($rawSecret, $storedCiphertext);

        // Public representation must mask the secret and never leak it.
        $public = $runtime->toPublicArray();
        self::assertTrue($public['configured']);
        self::assertTrue($public['has_sync_token']);
        self::assertSame('••••9876', $public['sync_token_preview']);
        self::assertSame('db', $public['token_source']);
        $encoded = (string) json_encode($public);
        self::assertStringNotContainsString($rawSecret, $encoded);

        // Updating another field with blank token keeps existing DB token intact.
        $runtime->saveFromInput([
            'gitlab_group' => 'platform/core',
            'gitlab_token' => '',
        ], 1_700_000_100);
        self::assertSame('platform/core', $runtime->gitlabGroup());
        self::assertSame($rawSecret, $runtime->gitlabToken());
    }

    public function testSettingsHttpEndpointsNeverLeakRawSyncToken(): void
    {
        $kernel = new Kernel('test', true);
        $kernel->boot();

        $secret = 'glpat-never-expose-to-browser-4321';
        $putRequest = Request::create(
            '/api/settings',
            'PUT',
            [],
            [],
            [],
            ['CONTENT_TYPE' => 'application/json'],
            (string) json_encode([
                'gitlab_url' => 'https://gitlab.company.test',
                'gitlab_group' => 'engineering',
                'gitlab_token' => $secret,
                'gitlab_rps' => 6,
                'required_approvals' => 2,
                'jira_url' => 'https://jira.company.test/browse/',
            ]),
        );
        $putResponse = $kernel->handle($putRequest);
        $kernel->terminate($putRequest, $putResponse);

        self::assertSame(200, $putResponse->getStatusCode());
        $putContent = (string) $putResponse->getContent();
        self::assertStringNotContainsString($secret, $putContent);
        $putDecoded = json_decode($putContent, true);
        self::assertIsArray($putDecoded);
        self::assertTrue($putDecoded['initial_sync_queued']);
        self::assertSame(
            '1',
            $this->connection->fetchOne("SELECT value FROM sync_state WHERE key = 'refresh_requested'"),
        );
        self::assertSame(
            'full',
            $this->connection->fetchOne("SELECT value FROM sync_state WHERE key = 'refresh_requested_mode'"),
        );

        $getRequest = Request::create('/api/settings', 'GET');
        $getResponse = $kernel->handle($getRequest);
        $kernel->terminate($getRequest, $getResponse);

        self::assertSame(200, $getResponse->getStatusCode());
        $getContent = (string) $getResponse->getContent();
        self::assertStringNotContainsString($secret, $getContent);

        $decoded = json_decode($getContent, true);
        self::assertIsArray($decoded);
        self::assertTrue($decoded['configured']);
        self::assertTrue($decoded['has_sync_token']);
        self::assertSame('••••4321', $decoded['sync_token_preview']);
        self::assertSame('https://gitlab.company.test', $decoded['gitlab_url']);
        self::assertSame('engineering', $decoded['gitlab_group']);
    }

    protected function tearDown(): void
    {
        $this->connection->close();
    }
}
