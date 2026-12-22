<?php

declare(strict_types=1);

namespace App\Tests\Integration;

use App\Config\AppConfig;
use App\Config\RuntimeConfig;
use App\Config\SecretCipher;
use App\Config\SettingsStore;
use App\Controller\CheckpointController;
use App\Controller\CoverageController;
use App\Controller\DiscussionController;
use App\Controller\TogglController;
use App\Metrics\MetricCalculator;
use App\ReadModel\ApiBuilder;
use App\ReadModel\DbalDatasetRepository;
use App\Review\Application\Sync\Synchronizer;
use App\Review\Infrastructure\Coverage\CoverageCacheStore;
use App\Review\Infrastructure\Coverage\CoverageService;
use App\Review\Infrastructure\GitLab\GitLabClientInterface;
use App\Review\Infrastructure\GitLab\GitLabHealthService;
use App\Review\Infrastructure\GitLab\GitLabReviewActionClientInterface;
use App\Review\Infrastructure\Persistence\DbalApprovalRepository;
use App\Review\Infrastructure\Persistence\DbalCommitRepository;
use App\Review\Infrastructure\Persistence\DbalDiscussionRepository;
use App\Review\Infrastructure\Persistence\DbalMergeRequestRepository;
use App\Review\Infrastructure\Persistence\DbalPipelineRepository;
use App\Review\Infrastructure\Persistence\DbalProjectRepository;
use App\Review\Infrastructure\Persistence\DbalUserRepository;
use App\Review\Infrastructure\Persistence\ReviewCheckpointStore;
use App\Review\Infrastructure\Toggl\TogglClientInterface;
use App\Shared\Infrastructure\Persistence\ConnectionFactory;
use App\Shared\Infrastructure\Persistence\SyncStateStore;
use App\Tests\Support\FakeGitLabClient;
use App\Tests\Support\FakeHub;
use App\Tests\Support\TestAppConfig;
use App\Tests\Support\TestSchema;
use Doctrine\DBAL\Connection;
use PHPUnit\Framework\TestCase;
use Symfony\Component\HttpFoundation\Request;

use function is_array;
use function json_decode;
use function json_encode;
use function sys_get_temp_dir;
use function time;
use function uniqid;
use function unlink;

final class Phase4ApiTest extends TestCase
{
    private string $dbPath;
    private AppConfig $config;
    private Connection $connection;
    private FakeHub $hub;

    protected function setUp(): void
    {
        $this->dbPath = sys_get_temp_dir() . '/cr-phase4-' . uniqid('', true) . '.sqlite';
        $this->config = TestAppConfig::create($this->dbPath);
        TestSchema::migrate($this->config);
        $this->connection = (new ConnectionFactory($this->config))->create();
        $this->hub = new FakeHub();
    }

    public function testCommitsBehindTargetPersistsFromGitLabFallbackAndExposesInApi(): void
    {
        $now = time();
        $fakeClient = new FakeGitLabClient();
        $fakeClient->projects = [
            ['id' => 10, 'path_with_namespace' => 'group/app', 'name' => 'App', 'avatar_url' => null],
        ];
        $fakeClient->mergeRequests['opened'] = [
            [
                'id' => 701,
                'iid' => 11,
                'project_id' => 10,
                'title' => 'REC-701 - Behind target test',
                'description' => 'Testing diverged count.',
                'author' => ['id' => 1, 'name' => 'Alice', 'username' => 'alice', 'avatar_url' => null],
                'state' => 'opened',
                'draft' => false,
                'created_at' => '2026-12-20T10:00:00Z',
                'updated_at' => '2026-12-20T12:00:00Z',
                'web_url' => 'https://gitlab.example.test/group/app/-/merge_requests/11',
                'target_branch' => 'master',
                'source_branch' => 'feat/behind',
                'diverged_commits_count' => 4,
                'sha' => 'sha701head',
            ],
        ];
        $fakeClient->mergeRequests['merged'] = [];

        $sync = new Synchronizer(
            $fakeClient,
            new DbalMergeRequestRepository($this->connection),
            new DbalUserRepository($this->connection),
            new DbalProjectRepository($this->connection),
            new DbalApprovalRepository($this->connection),
            new DbalDiscussionRepository($this->connection),
            new DbalCommitRepository($this->connection),
            new DbalPipelineRepository($this->connection),
            new SyncStateStore($this->connection),
            $this->connection,
            $this->config,
        );
        $sync->full($now);

        $builder = new ApiBuilder(
            new DbalDatasetRepository($this->connection),
            new MetricCalculator(),
            $this->config,
            new SyncStateStore($this->connection),
        );
        $data = $builder->build('day', $now);
        /** @var list<array<string, mixed>> $mrs */
        $mrs = $data['mrs'];
        self::assertCount(1, $mrs);
        self::assertSame(4, $mrs[0]['commits_behind_target']);
        self::assertSame('master', $mrs[0]['target_branch']);
        self::assertSame('feat/behind', $mrs[0]['source_branch']);
    }

    public function testCoverageServiceParsesCachesAndReportsMissingArtifactReasons(): void
    {
        $now = time();
        $this->seedMr(801, 10, 81, 'sha801');

        $coberturaXml = '<coverage><packages><package><classes><class filename="src/Foo.php">'
            . '<lines><line number="12" hits="3"/><line number="13" hits="0"/></lines>'
            . '</class></classes></package></packages></coverage>';

        $client = new class ($coberturaXml) implements GitLabClientInterface {
            /** @var list<array<string, mixed>> */
            public array $pipelines = [];

            /** @var list<array<string, mixed>> */
            public array $jobs = [];

            public int $rawGetCalls = 0;

            public function __construct(private readonly string $xml)
            {
            }

            public function groupProjects(string $groupPath): array
            {
                return [];
            }

            public function groupMergeRequests(string $groupPath, array $query): array
            {
                return [];
            }

            public function mergeRequest(int $projectId, int $iid): array
            {
                return [];
            }

            public function approvals(int $projectId, int $iid): array
            {
                return [];
            }

            public function discussions(int $projectId, int $iid): array
            {
                return [];
            }

            public function pipelines(int $projectId, int $iid): array
            {
                return $this->pipelines;
            }

            public function jobs(int $projectId, int $pipelineId): array
            {
                return $this->jobs;
            }

            public function commits(int $projectId, int $iid): array
            {
                return [];
            }

            public function commitStats(int $projectId, string $sha): array
            {
                return [];
            }

            public function authorMergeRequestCount(int $authorId): int
            {
                return 0;
            }

            public function rawGet(string $path, array $query = []): array
            {
                $this->rawGetCalls++;

                return ['status' => 200, 'body' => $this->xml, 'seconds' => 0.01];
            }
        };

        $cache = new CoverageCacheStore($this->connection);
        $service = new CoverageService($client, $cache);
        $controller = new CoverageController(
            new DbalMergeRequestRepository($this->connection),
            new DbalDatasetRepository($this->connection),
            $service,
        );

        // 1. Running pipeline -> unavailable with clear reason, NOT cached
        $client->pipelines = [['id' => 501, 'sha' => 'sha801', 'status' => 'running']];
        $runningJson = $controller->coverage(801, Request::create('/api/mrs/801/coverage'))->getContent();
        $runningResp = $this->decodeJson($runningJson);
        self::assertFalse($runningResp['available']);
        self::assertIsString($runningResp['reason']);
        self::assertStringContainsString('still running', $runningResp['reason']);

        // 2. Success pipeline with Cobertura artifact -> parsed and cached!
        $client->pipelines = [['id' => 502, 'sha' => 'sha801', 'status' => 'success']];
        $client->jobs = [[
            'id' => 9001,
            'artifacts' => [['file_type' => 'cobertura', 'filename' => 'coverage/cobertura.xml']],
        ]];
        $okResp = $this->decodeJson($controller->coverage(801, Request::create('/api/mrs/801/coverage'))->getContent());
        self::assertTrue($okResp['available']);
        self::assertFalse($okResp['cached']);
        self::assertSame(1, $client->rawGetCalls);

        // Second call serves from mr_coverage_cache with zero extra GitLab calls
        $cachedJson = $controller->coverage(801, Request::create('/api/mrs/801/coverage'))->getContent();
        $cachedResp = $this->decodeJson($cachedJson);
        self::assertTrue($cachedResp['available']);
        self::assertTrue($cachedResp['cached']);
        self::assertSame(1, $client->rawGetCalls);

        // 3. Missing artifact on another MR -> structured unavailable reason
        $this->seedMr(802, 10, 82, 'sha802');
        $client->pipelines = [['id' => 503, 'sha' => 'sha802', 'status' => 'success']];
        $client->jobs = [['id' => 9002, 'artifacts' => []]];
        $missingJson = $controller->coverage(802, Request::create('/api/mrs/802/coverage'))->getContent();
        $missingResp = $this->decodeJson($missingJson);
        self::assertFalse($missingResp['available']);
        self::assertIsString($missingResp['reason']);
        self::assertStringContainsString('No Cobertura XML artifact', $missingResp['reason']);
    }

    public function testCheckpointsPersistFallbackWhenNoPatAndSelectivelyInvalidate(): void
    {
        $this->seedMr(810, 10, 810, 'sha_v1');

        $store = new ReviewCheckpointStore($this->connection);

        // Pure selective invalidation check
        $inv = ReviewCheckpointStore::applySelectiveInvalidation(
            ['src/Changed.php' => 'blob_old', 'src/Unchanged.php' => 'blob_same'],
            ['src/Changed.php' => 'blob_new', 'src/Unchanged.php' => 'blob_same'],
        );
        self::assertSame(['src/Unchanged.php' => 'blob_same'], $inv['seen_files']);
        self::assertSame(['src/Changed.php'], $inv['invalidated_files']);

        $fakeClient = $this->createFakeReviewActionClient();
        $health = $this->createHealthService();
        $controller = new CheckpointController(
            new DbalMergeRequestRepository($this->connection),
            new DbalDatasetRepository($this->connection),
            $store,
            $fakeClient,
            $health,
        );

        // Missing PAT -> 401 with explicit localStorage fallback notice
        $noPat = $controller->get(810, Request::create('/api/mrs/810/checkpoint', 'GET'));
        self::assertSame(401, $noPat->getStatusCode());
        $noPatBody = $this->decodeJson($noPat->getContent());
        self::assertSame('localStorage', $noPatBody['fallback']);

        // PUT with PAT persists scroll_offset and seen_files
        $putReq = Request::create(
            '/api/mrs/810/checkpoint',
            'PUT',
            [],
            [],
            [],
            ['HTTP_X_GITLAB_TOKEN' => 'glpat-reviewer'],
            (string) json_encode([
                'head_sha' => 'sha_v1',
                'last_file_path' => 'src/Foo.php',
                'scroll_offset' => 420,
                'seen_files' => ['src/Foo.php' => 'blob_foo'],
            ]),
        );
        $putResp = $controller->put(810, $putReq);
        self::assertSame(200, $putResp->getStatusCode());

        // GET restores exact saved state
        $getReq = Request::create(
            '/api/mrs/810/checkpoint',
            'GET',
            [],
            [],
            [],
            ['HTTP_X_GITLAB_TOKEN' => 'glpat-reviewer'],
        );
        $getResp = $controller->get(810, $getReq);
        self::assertSame(200, $getResp->getStatusCode());
        $getBody = $this->decodeJson($getResp->getContent());
        self::assertTrue($getBody['exists']);
        /** @var array<string, mixed> $cp */
        $cp = $getBody['checkpoint'];
        self::assertSame(420, $cp['scroll_offset']);
        self::assertSame('src/Foo.php', $cp['last_file_path']);
        self::assertSame(['src/Foo.php' => 'blob_foo'], $cp['seen_files']);
    }

    public function testTogglProxyRoundingAndHeaderForwarding(): void
    {
        self::assertSame(15, TogglController::roundBillableMinutes(1));
        self::assertSame(15, TogglController::roundBillableMinutes(7 * 60 + 42));
        self::assertSame(15, TogglController::roundBillableMinutes(15 * 60));
        self::assertSame(16, TogglController::roundBillableMinutes(15 * 60 + 1));
        self::assertSame(23, TogglController::roundBillableMinutes(22 * 60 + 10));

        $fakeToggl = new class implements TogglClientInterface {
            public string $lastToken = '';
            public int $lastWorkspace = 0;

            /** @var array<string, mixed> */
            public array $lastPayload = [];

            public function createTimeEntry(string $apiToken, int $workspaceId, array $payload): array
            {
                $this->lastToken = $apiToken;
                $this->lastWorkspace = $workspaceId;
                $this->lastPayload = $payload;

                return ['status' => 200, 'body' => '{"id":555,"duration":900}'];
            }

            public function fetchWorkspaces(string $apiToken): array
            {
                return ['status' => 200, 'body' => '[{"id":7,"name":"Eng"}]'];
            }
        };

        $controller = new TogglController($fakeToggl);

        // Missing token -> 401
        $noTok = $controller->createTimeEntry(Request::create('/api/toggl/time-entries', 'POST'));
        self::assertSame(401, $noTok->getStatusCode());

        // Elapsed 420s rounds up to 15 min (900s) and forwards X-Toggl-Token cleanly
        $req = Request::create(
            '/api/toggl/time-entries',
            'POST',
            [],
            [],
            [],
            ['HTTP_X_TOGGL_TOKEN' => 'tgl-secret-user-token'],
            (string) json_encode([
                'workspace_id' => 7,
                'description' => 'REC-701',
                'elapsed_seconds' => 420,
                'tags' => 'code-review, backend',
            ]),
        );
        $resp = $controller->createTimeEntry($req);
        self::assertSame(201, $resp->getStatusCode());
        $body = $this->decodeJson($resp->getContent());
        self::assertTrue($body['ok']);
        self::assertSame(15, $body['duration_minutes']);
        self::assertSame(900, $body['duration_seconds']);
        self::assertSame('tgl-secret-user-token', $fakeToggl->lastToken);
        self::assertSame(7, $fakeToggl->lastWorkspace);
        self::assertSame(['code-review', 'backend'], $fakeToggl->lastPayload['tags']);
    }

    public function testDiscussionEndpointsReadCreateReplyResolve(): void
    {
        $this->seedMr(820, 10, 820, 'sha_820');
        $fakeClient = $this->createFakeReviewActionClient();
        $health = $this->createHealthService();
        $controller = new DiscussionController(
            new DbalMergeRequestRepository($this->connection),
            $fakeClient,
            $health,
        );

        // GET list (works without personal PAT using shared token)
        $listResp = $controller->list(820, Request::create('/api/mrs/820/discussions', 'GET'));
        self::assertSame(200, $listResp->getStatusCode());
        $listBody = $this->decodeJson($listResp->getContent());
        /** @var list<array<string, mixed>> $discs */
        $discs = $listBody['discussions'];
        self::assertCount(1, $discs);
        self::assertSame('d-1', $discs[0]['id']);

        // POST without PAT -> 401
        $noPat = $controller->create(820, Request::create('/api/mrs/820/discussions', 'POST'));
        self::assertSame(401, $noPat->getStatusCode());

        // POST inline discussion with PAT -> 201
        $createReq = Request::create(
            '/api/mrs/820/discussions',
            'POST',
            [],
            [],
            [],
            ['HTTP_X_GITLAB_TOKEN' => 'glpat-ok'],
            (string) json_encode([
                'body' => 'Nit: rename variable.',
                'file_path' => 'src/App.php',
                'new_line' => 24,
            ]),
        );
        self::assertSame(201, $controller->create(820, $createReq)->getStatusCode());

        // POST reply -> 201
        $replyReq = Request::create(
            '/api/mrs/820/discussions/d-1/notes',
            'POST',
            [],
            [],
            [],
            ['HTTP_X_GITLAB_TOKEN' => 'glpat-ok'],
            (string) json_encode(['body' => 'Done!']),
        );
        self::assertSame(201, $controller->reply(820, 'd-1', $replyReq)->getStatusCode());

        // PATCH resolve -> 200
        $resolveReq = Request::create(
            '/api/mrs/820/discussions/d-1',
            'PATCH',
            [],
            [],
            [],
            ['HTTP_X_GITLAB_TOKEN' => 'glpat-ok'],
            (string) json_encode(['resolved' => true]),
        );
        $resolveResp = $controller->resolve(820, 'd-1', $resolveReq);
        self::assertSame(200, $resolveResp->getStatusCode());
        $resolveBody = $this->decodeJson($resolveResp->getContent());
        self::assertTrue($resolveBody['resolved']);
    }

    protected function tearDown(): void
    {
        $this->connection->close();
        @unlink($this->dbPath);
        @unlink($this->dbPath . '-wal');
        @unlink($this->dbPath . '-shm');
    }

    private function createHealthService(): GitLabHealthService
    {
        $settingsStore = new SettingsStore($this->connection);
        $runtimeConfig = new RuntimeConfig($this->config, $settingsStore, new SecretCipher('test-secret'));

        return new GitLabHealthService(new FakeGitLabClient(), $runtimeConfig, $settingsStore, $this->hub);
    }

    private function seedMr(int $id, int $projectId, int $iid, string $headSha): void
    {
        (new DbalProjectRepository($this->connection))->upsert([
            'id' => $projectId,
            'path_with_namespace' => 'group/app',
            'name' => 'App',
            'avatar_url' => null,
        ]);
        (new DbalUserRepository($this->connection))->upsert([
            'id' => 1,
            'name' => 'Alice',
            'username' => 'alice',
            'avatar_url' => null,
        ]);
        (new DbalMergeRequestRepository($this->connection))->upsert([
            'id' => $id,
            'iid' => $iid,
            'project_id' => $projectId,
            'title' => 'MR ' . $id,
            'description' => 'desc',
            'author_id' => 1,
            'state' => 'opened',
            'draft' => 0,
            'created_at' => time() - 3600,
            'merged_at' => null,
            'closed_at' => null,
            'updated_at' => time(),
            'web_url' => 'https://gitlab.example.test/group/app/-/merge_requests/' . $iid,
            'merge_status' => 'can_be_merged',
            'has_conflicts' => 0,
            'labels' => '[]',
            'head_sha' => $headSha,
            'target_branch' => 'master',
            'source_branch' => 'feat/' . $id,
            'commits_behind_target' => 2,
        ]);
    }

    private function createFakeReviewActionClient(): GitLabReviewActionClientInterface
    {
        return new class implements GitLabReviewActionClientInterface {
            public function verifyPersonalUser(string $personalToken): array
            {
                return ['status' => 200, 'body' => '{"id":2,"name":"Bob","username":"bob"}', 'seconds' => 0.01];
            }

            public function approveMergeRequest(int $projectId, int $iid, string $personalToken): array
            {
                return ['status' => 201, 'body' => '{}', 'seconds' => 0.01];
            }

            public function requestChangesMergeRequest(
                int $projectId,
                int $iid,
                string $personalToken,
                string $note = '',
            ): array {
                return ['status' => 201, 'body' => '{}', 'seconds' => 0.01];
            }

            public function fetchMergeRequestDiscussions(
                int $projectId,
                int $iid,
                null|string $personalToken = null,
            ): array {
                $body = (string) json_encode([[
                    'id' => 'd-1',
                    'notes' => [[
                        'id' => 101,
                        'body' => 'Check null handling',
                        'created_at' => '2026-12-22T10:00:00Z',
                        'resolvable' => true,
                        'resolved' => false,
                        'system' => false,
                        'author' => ['id' => 2, 'name' => 'Bob', 'username' => 'bob', 'avatar_url' => null],
                        'position' => ['new_path' => 'src/App.php', 'new_line' => 24],
                    ]],
                ]]);

                return ['status' => 200, 'body' => $body, 'seconds' => 0.01];
            }

            public function createInlineDiscussion(
                int $projectId,
                int $iid,
                string $personalToken,
                array $payload,
            ): array {
                $body = (string) json_encode([
                    'id' => 'd-new',
                    'notes' => [[
                        'id' => 102,
                        'body' => $payload['body'] ?? '',
                        'created_at' => '2026-12-22T11:00:00Z',
                        'resolvable' => true,
                        'resolved' => false,
                        'system' => false,
                        'author' => ['id' => 2, 'name' => 'Bob', 'username' => 'bob', 'avatar_url' => null],
                        'position' => $payload['position'] ?? null,
                    ]],
                ]);

                return ['status' => 201, 'body' => $body, 'seconds' => 0.01];
            }

            public function replyToDiscussion(
                int $projectId,
                int $iid,
                string $discussionId,
                string $personalToken,
                string $body,
            ): array {
                $resp = (string) json_encode([
                    'id' => 103,
                    'body' => $body,
                    'created_at' => '2026-12-22T11:05:00Z',
                    'author' => ['id' => 2, 'name' => 'Bob', 'username' => 'bob', 'avatar_url' => null],
                ]);

                return ['status' => 201, 'body' => $resp, 'seconds' => 0.01];
            }

            public function resolveDiscussion(
                int $projectId,
                int $iid,
                string $discussionId,
                string $personalToken,
                bool $resolved,
            ): array {
                return ['status' => 200, 'body' => '{"id":"' . $discussionId . '"}', 'seconds' => 0.01];
            }
        };
    }

    /**
     * @return array<string, mixed>
     */
    private function decodeJson(string|false $content): array
    {
        self::assertIsString($content);
        $decoded = json_decode($content, true);
        self::assertTrue(is_array($decoded));
        /** @var array<string, mixed> $decoded */

        return $decoded;
    }
}
