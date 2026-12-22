<?php

declare(strict_types=1);

namespace App\Tests\Integration;

use App\Config\RuntimeConfig;
use App\Config\SecretCipher;
use App\Config\SettingsStore;
use App\Review\Infrastructure\GitLab\GitLabClientInterface;
use App\Review\Infrastructure\GitLab\GitLabHealthService;
use App\Shared\Infrastructure\Persistence\ConnectionFactory;
use App\Tests\Support\FakeHub;
use App\Tests\Support\TestAppConfig;
use App\Tests\Support\TestSchema;
use PHPUnit\Framework\TestCase;

use function array_filter;
use function array_values;
use function sys_get_temp_dir;
use function uniqid;

final class GitLabHealthServiceTest extends TestCase
{
    public function testCachesProbeBrieflyAndPublishesVpnTransitions(): void
    {
        $config = TestAppConfig::create(
            sys_get_temp_dir() . '/cr-dashboard-health-' . uniqid('', true) . '.sqlite',
        );
        TestSchema::migrate($config);
        $connection = (new ConnectionFactory($config))->create();
        $settingsStore = new SettingsStore($connection);
        $runtime = new RuntimeConfig($config, $settingsStore, new SecretCipher('test-secret'));
        $hub = new FakeHub();

        $probeClient = new class () implements GitLabClientInterface {
            public int $rawGetCalls = 0;
            public int $nextStatus = 200;
            public string $nextBody = '{"version":"17.6"}';

            /** @return list<array<string, mixed>> */
            public function groupProjects(string $groupPath): array
            {
                return [];
            }

            /** @param array<string, int|string> $query @return list<array<string, mixed>> */
            public function groupMergeRequests(string $groupPath, array $query): array
            {
                return [];
            }

            /** @return array<string, mixed> */
            public function mergeRequest(int $projectId, int $iid): array
            {
                return [];
            }

            /** @return array<string, mixed> */
            public function approvals(int $projectId, int $iid): array
            {
                return [];
            }

            /** @return list<array<string, mixed>> */
            public function discussions(int $projectId, int $iid): array
            {
                return [];
            }

            /** @return list<array<string, mixed>> */
            public function pipelines(int $projectId, int $iid): array
            {
                return [];
            }

            /** @return list<array<string, mixed>> */
            public function jobs(int $projectId, int $pipelineId): array
            {
                return [];
            }

            /** @return list<array<string, mixed>> */
            public function commits(int $projectId, int $iid): array
            {
                return [];
            }

            /** @return array<string, mixed> */
            public function commitStats(int $projectId, string $sha): array
            {
                return [];
            }

            public function authorMergeRequestCount(int $authorId): int
            {
                return 0;
            }

            /** @param array<string, int|string> $query @return array{status: int, body: string, seconds: float} */
            public function rawGet(string $path, array $query = []): array
            {
                $this->rawGetCalls++;

                return ['status' => $this->nextStatus, 'body' => $this->nextBody, 'seconds' => 0.05];
            }
        };

        $health = new GitLabHealthService($probeClient, $runtime, $settingsStore, $hub);

        // First probe succeeds.
        $r1 = $health->check(1000, false);
        self::assertTrue($r1['reachable']);
        self::assertFalse($r1['vpn_down']);
        self::assertFalse($r1['cached']);
        self::assertSame(1, $probeClient->rawGetCalls);

        // Within 25s TTL: cached result returned without hitting GitLab.
        $r2 = $health->check(1010, false);
        self::assertTrue($r2['cached']);
        self::assertSame(1, $probeClient->rawGetCalls);

        // Forced retry hits GitLab immediately; simulate VPN timeout (status 0).
        $probeClient->nextStatus = 0;
        $probeClient->nextBody = 'Connection timed out';
        $r3 = $health->check(1012, true);
        self::assertFalse($r3['reachable']);
        self::assertTrue($r3['vpn_down']);
        self::assertSame(2, $probeClient->rawGetCalls);

        // Transition published to Mercure `health` topic.
        $healthEvents = array_values(array_filter(
            $hub->published,
            static fn (array $e): bool => $e['topic'] === 'health',
        ));
        self::assertCount(1, $healthEvents);
        self::assertTrue($healthEvents[0]['data']['vpn_down']);

        // Recovery on retry publishes recovery event so modal auto-closes.
        $probeClient->nextStatus = 200;
        $probeClient->nextBody = '{"version":"17.6"}';
        $r4 = $health->check(1015, true);
        self::assertTrue($r4['reachable']);
        self::assertFalse($r4['vpn_down']);
        $healthEventsAfter = array_values(array_filter(
            $hub->published,
            static fn (array $e): bool => $e['topic'] === 'health',
        ));
        self::assertCount(2, $healthEventsAfter);
        self::assertFalse($healthEventsAfter[1]['data']['vpn_down']);

        // 401 must NOT trigger VPN-down.
        $probeClient->nextStatus = 401;
        $probeClient->nextBody = 'Unauthorized';
        $r5 = $health->check(1050, true);
        self::assertTrue($r5['reachable']);
        self::assertFalse($r5['vpn_down']);
        self::assertTrue($r5['auth_error']);
    }
}
