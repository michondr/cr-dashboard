<?php

declare(strict_types=1);

namespace App\Tests\Integration;

use App\Config\AppConfig;
use App\Config\RuntimeConfig;
use App\Config\SecretCipher;
use App\Config\SettingsStore;
use App\Controller\ScheduleController;
use App\Kernel;
use App\Review\Application\Schedule\CronScheduler;
use App\Review\Application\Schedule\ScheduledJobRunnerInterface;
use App\Review\Infrastructure\GitLab\GitLabException;
use App\Review\Infrastructure\GitLab\GitLabHealthService;
use App\Review\Infrastructure\Persistence\CronScheduleStore;
use App\Shared\Infrastructure\Persistence\ConnectionFactory;
use App\Tests\Support\FakeGitLabClient;
use App\Tests\Support\FakeHub;
use App\Tests\Support\TestAppConfig;
use App\Tests\Support\TestSchema;
use DateTimeImmutable;
use DateTimeZone;
use Doctrine\DBAL\Connection;
use PHPUnit\Framework\TestCase;
use Symfony\Component\HttpFoundation\Request;

use function array_filter;
use function array_values;
use function json_decode;
use function json_encode;

final class CronSchedulerTest extends TestCase
{
    private AppConfig $config;
    private Connection $connection;
    private CronScheduleStore $store;
    private FakeHub $hub;
    private GitLabHealthService $healthService;

    protected function setUp(): void
    {
        $this->config = TestAppConfig::create();
        TestSchema::migrate($this->config);
        $this->connection = (new ConnectionFactory($this->config))->create();
        $this->store = new CronScheduleStore($this->connection);
        $this->hub = new FakeHub();
        $settingsStore = new SettingsStore($this->connection);
        $runtimeConfig = new RuntimeConfig($this->config, $settingsStore, new SecretCipher('test-secret'));
        $this->healthService = new GitLabHealthService(
            new FakeGitLabClient(),
            $runtimeConfig,
            $settingsStore,
            $this->hub,
        );
    }

    public function testLiveScheduleEditsTakeEffectWithoutRestartAndDeduplicateSameMinute(): void
    {
        $runner = new class () implements ScheduledJobRunnerInterface {
            /** @var list<string> */
            public array $executed = [];

            public function run(string $jobKey, int $now): void
            {
                $this->executed[] = $jobKey;
            }
        };

        $scheduler = new CronScheduler($this->store, $runner, $this->healthService, $this->hub);

        // Update nightly_sync live in DB to 14:15 UTC and disable rank_users.
        $this->store->save(CronScheduleStore::JOB_NIGHTLY_SYNC, '15 14 * * *', true);
        $this->store->save(CronScheduleStore::JOB_RANK_USERS, '15 14 * * *', false);

        $at1414 = (new DateTimeImmutable('2026-12-22 14:14:00', new DateTimeZone('UTC')))->getTimestamp();
        $at1415 = (new DateTimeImmutable('2026-12-22 14:15:10', new DateTimeZone('UTC')))->getTimestamp();
        $at1415Later = (new DateTimeImmutable('2026-12-22 14:15:45', new DateTimeZone('UTC')))->getTimestamp();

        self::assertSame([], $scheduler->tick($at1414));

        $outcomes = $scheduler->tick($at1415);
        self::assertCount(1, $outcomes);
        self::assertSame(CronScheduleStore::JOB_NIGHTLY_SYNC, $outcomes[0]['job_key']);
        self::assertSame(CronScheduler::STATUS_OK, $outcomes[0]['status']);
        self::assertSame([CronScheduleStore::JOB_NIGHTLY_SYNC], $runner->executed);

        $syncEvents = array_values(array_filter(
            $this->hub->published,
            static fn (array $e): bool => $e['topic'] === 'data' && $e['data']['type'] === 'sync_complete',
        ));
        self::assertCount(1, $syncEvents);
        self::assertSame(CronScheduleStore::JOB_NIGHTLY_SYNC, $syncEvents[0]['data']['job_key']);

        // Second tick within the same minute must NOT double-run the job.
        self::assertSame([], $scheduler->tick($at1415Later));
        self::assertSame([CronScheduleStore::JOB_NIGHTLY_SYNC], $runner->executed);
    }

    public function testVpnFailureIsRecordedCleanlyAndNotifiesOnlineUsersOverMercure(): void
    {
        $runner = new class () implements ScheduledJobRunnerInterface {
            public function run(string $jobKey, int $now): void
            {
                throw GitLabException::transportError('Connection timed out connecting to gitlab.internal');
            }
        };

        $scheduler = new CronScheduler($this->store, $runner, $this->healthService, $this->hub);
        $this->store->save(CronScheduleStore::JOB_NIGHTLY_SYNC, '0 3 * * *', true);

        $at0300 = (new DateTimeImmutable('2026-12-22 03:00:00', new DateTimeZone('UTC')))->getTimestamp();
        $outcomes = $scheduler->tick($at0300);

        self::assertCount(1, $outcomes);
        self::assertSame(CronScheduler::STATUS_VPN_FAILED, $outcomes[0]['status']);
        self::assertTrue($outcomes[0]['vpn_down']);

        $saved = $this->store->find(CronScheduleStore::JOB_NIGHTLY_SYNC, $at0300);
        self::assertNotNull($saved);
        self::assertSame(CronScheduler::STATUS_VPN_FAILED, $saved['last_status']);
        self::assertStringContainsString('VPN', (string) $saved['last_error']);

        $systemEvents = array_values(array_filter(
            $this->hub->published,
            static fn (array $e): bool => $e['topic'] === 'system' && $e['data']['type'] === 'cron_failed',
        ));
        self::assertCount(1, $systemEvents);
        self::assertTrue($systemEvents[0]['data']['vpn_down']);

        $healthEvents = array_values(array_filter(
            $this->hub->published,
            static fn (array $e): bool => $e['topic'] === 'health',
        ));
        self::assertCount(1, $healthEvents);
        self::assertTrue($healthEvents[0]['data']['vpn_down']);
    }

    public function test401AuthFailureDoesNotTriggerVpnDown(): void
    {
        $runner = new class () implements ScheduledJobRunnerInterface {
            public function run(string $jobKey, int $now): void
            {
                throw GitLabException::httpError(401, 'GitLab API error 401: Unauthorized');
            }
        };

        $scheduler = new CronScheduler($this->store, $runner, $this->healthService, $this->hub);
        $this->store->save(CronScheduleStore::JOB_RANK_USERS, '33 4 * * *', true);

        $at0433 = (new DateTimeImmutable('2026-12-22 04:33:00', new DateTimeZone('UTC')))->getTimestamp();
        $outcomes = $scheduler->tick($at0433);

        self::assertCount(1, $outcomes);
        self::assertSame(CronScheduler::STATUS_FAILED, $outcomes[0]['status']);
        self::assertFalse($outcomes[0]['vpn_down']);

        $healthEvents = array_values(array_filter(
            $this->hub->published,
            static fn (array $e): bool => $e['topic'] === 'health',
        ));
        self::assertCount(1, $healthEvents);
        self::assertFalse($healthEvents[0]['data']['vpn_down']);
        self::assertTrue($healthEvents[0]['data']['auth_error']);
    }

    public function testScheduleHttpApiValidatesAndPersists(): void
    {
        $kernel = new Kernel('test', true);
        $kernel->boot();

        $putValid = Request::create(
            '/api/schedules/nightly_sync',
            'PUT',
            [],
            [],
            [],
            ['CONTENT_TYPE' => 'application/json'],
            (string) json_encode(['cron_expression' => '15 2 * * 1-5', 'enabled' => true]),
        );
        $res = $kernel->handle($putValid);
        $kernel->terminate($putValid, $res);
        self::assertSame(200, $res->getStatusCode());
        $body = json_decode((string) $res->getContent(), true);
        self::assertIsArray($body);
        self::assertIsArray($body['schedule']);
        self::assertSame('15 2 * * 1-5', $body['schedule']['cron_expression']);
        self::assertSame('At 02:15, Monday through Friday (UTC)', $body['schedule']['description']);

        $putInvalid = Request::create(
            '/api/schedules/nightly_sync',
            'PUT',
            [],
            [],
            [],
            ['CONTENT_TYPE' => 'application/json'],
            (string) json_encode(['cron_expression' => 'not a cron']),
        );
        $badRes = $kernel->handle($putInvalid);
        $kernel->terminate($putInvalid, $badRes);
        self::assertSame(422, $badRes->getStatusCode());
    }

    public function testCronErrorDismissalPersistsEmitsMercureAndAllowsFutureFailuresToResurface(): void
    {
        $runner = new class () implements ScheduledJobRunnerInterface {
            public function run(string $jobKey, int $now): void
            {
                throw GitLabException::transportError('VPN tunnel down');
            }
        };

        $scheduler = new CronScheduler($this->store, $runner, $this->healthService, $this->hub);
        $this->store->save(CronScheduleStore::JOB_NIGHTLY_SYNC, '0 3 * * *', true);

        // 1. Initial VPN failure sets has_active_error = true
        $day1 = (new DateTimeImmutable('2026-12-22 03:00:00', new DateTimeZone('UTC')))->getTimestamp();
        $scheduler->tick($day1);
        $failed = $this->store->find(CronScheduleStore::JOB_NIGHTLY_SYNC, $day1);
        self::assertNotNull($failed);
        self::assertTrue($failed['has_active_error']);
        self::assertNull($failed['error_dismissed_at']);

        // 2. Dismissing via ScheduleController persists error_dismissed_at, clears last_error, emits Mercure
        $controller = new ScheduleController($this->store, $this->hub);
        $dismissResp = $controller->dismissError(CronScheduleStore::JOB_NIGHTLY_SYNC);
        self::assertSame(200, $dismissResp->getStatusCode());
        $dismissBody = json_decode((string) $dismissResp->getContent(), true);
        self::assertIsArray($dismissBody);
        self::assertTrue($dismissBody['ok']);
        /** @var array<string, mixed> $schedulePayload */
        $schedulePayload = $dismissBody['schedule'];
        self::assertFalse($schedulePayload['has_active_error']);
        self::assertNull($schedulePayload['last_error']);
        self::assertNotNull($schedulePayload['error_dismissed_at']);

        // Reloading GET /api/schedules reflects persisted dismissal
        $listResp = $controller->list();
        $listBody = json_decode((string) $listResp->getContent(), true);
        self::assertIsArray($listBody);
        /** @var list<array<string, mixed>> $schedules */
        $schedules = $listBody['schedules'];
        $nightly = array_values(array_filter(
            $schedules,
            static fn (array $s): bool => $s['job_key'] === CronScheduleStore::JOB_NIGHTLY_SYNC,
        ))[0];
        self::assertFalse($nightly['has_active_error']);

        $dismissEvents = array_values(array_filter(
            $this->hub->published,
            static fn (array $e): bool => $e['topic'] === 'system' && $e['data']['type'] === 'cron_error_dismissed',
        ));
        self::assertCount(1, $dismissEvents);
        self::assertSame(CronScheduleStore::JOB_NIGHTLY_SYNC, $dismissEvents[0]['data']['job_key']);

        // 3. A subsequent future failure on Day 2 resets error_dismissed_at and re-surfaces cleanly!
        $day2 = (new DateTimeImmutable('2026-12-23 03:00:00', new DateTimeZone('UTC')))->getTimestamp();
        $scheduler->tick($day2);
        $failedAgain = $this->store->find(CronScheduleStore::JOB_NIGHTLY_SYNC, $day2);
        self::assertNotNull($failedAgain);
        self::assertTrue($failedAgain['has_active_error']);
        self::assertNull($failedAgain['error_dismissed_at']);
        self::assertStringContainsString('VPN', (string) $failedAgain['last_error']);

        // 4. Bulk dismiss-errors clears all active failures
        $bulkResp = $controller->dismissAllErrors();
        self::assertSame(200, $bulkResp->getStatusCode());
        $bulkBody = json_decode((string) $bulkResp->getContent(), true);
        self::assertIsArray($bulkBody);
        self::assertTrue($bulkBody['ok']);
        self::assertSame(1, $bulkBody['dismissed_count']);
        $afterBulk = $this->store->find(CronScheduleStore::JOB_NIGHTLY_SYNC, $day2);
        self::assertNotNull($afterBulk);
        self::assertFalse($afterBulk['has_active_error']);
    }

    protected function tearDown(): void
    {
        $this->connection->close();
    }
}
