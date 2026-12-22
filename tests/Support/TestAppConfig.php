<?php

declare(strict_types=1);

namespace App\Tests\Support;

use App\Config\AppConfig;

use function array_key_exists;
use function array_merge;
use function dirname;
use function getenv;
use function is_string;

final class TestAppConfig
{
    public const DEFAULT_TEST_DATABASE_URL =
        'postgresql://cr:cr@127.0.0.1:5432/cr_dashboard_test?serverVersion=17&charset=utf8';

    /**
     * @param array<string, mixed> $overrides
     */
    public static function create(null|string $databaseUrl = null, array $overrides = []): AppConfig
    {
        $resolvedUrl = self::resolveDatabaseUrl($databaseUrl);
        $arguments = self::defaults($resolvedUrl, $overrides);
        /** @var array{
         *   databaseUrl: string,
         *   gitlabUrl: string,
         *   gitlabGroup: string,
         *   gitlabToken: string,
         *   gitlabRps: float,
         *   gitlabProjects: list<string>,
         *   retentionDays: int,
         *   requiredApprovals: int,
         *   jiraUrl: string,
         *   slackToken: string,
         *   slackChannel: string,
         *   appUrl: string,
         *   projectRoot: string,
         *   gitReposDir: string
         * } $arguments
         */

        return new AppConfig(...$arguments);
    }

    private static function resolveDatabaseUrl(null|string $explicit): string
    {
        if ($explicit !== null && $explicit !== '') {
            return $explicit;
        }

        $envVal = getenv('DATABASE_URL');
        if (is_string($envVal) && $envVal !== '') {
            return $envVal;
        }

        if (
            array_key_exists('DATABASE_URL', $_ENV)
            && is_string($_ENV['DATABASE_URL'])
            && $_ENV['DATABASE_URL'] !== ''
        ) {
            return $_ENV['DATABASE_URL'];
        }

        return self::DEFAULT_TEST_DATABASE_URL;
    }

    /**
     * @param array<string, mixed> $overrides
     *
     * @return array<string, mixed>
     */
    private static function defaults(string $databaseUrl, array $overrides): array
    {
        return array_merge(
            [
                'databaseUrl' => $databaseUrl,
                'gitlabUrl' => 'https://gitlab.example.test',
                'gitlabGroup' => 'group',
                'gitlabToken' => 'test-token',
                'gitlabRps' => 1000.0,
                'gitlabProjects' => [],
                'retentionDays' => 90,
                'requiredApprovals' => 2,
                'jiraUrl' => 'https://jira.example.test/browse/',
                'slackToken' => '',
                'slackChannel' => '',
                'appUrl' => '',
                'projectRoot' => dirname(__DIR__, 2),
                'gitReposDir' => '/tmp/cr-dashboard-test-repos',
            ],
            $overrides,
        );
    }
}
