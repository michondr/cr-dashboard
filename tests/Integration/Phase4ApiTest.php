<?php

declare(strict_types=1);

namespace App\Tests\Integration;

use App\Config\AppConfig;
use App\Config\RuntimeConfig;
use App\Config\SecretCipher;
use App\Config\SettingsStore;
use App\Controller\CheckpointController;
use App\Controller\CoverageController;
use App\Controller\DiffController;
use App\Controller\DiscussionController;
use App\Controller\PipelineStatusController;
use App\Controller\ProjectUploadController;
use App\Controller\TogglController;
use App\Metrics\JiraTicket;
use App\Metrics\LeaderboardCalculator;
use App\Metrics\MetricCalculator;
use App\ReadModel\ApiBuilder;
use App\ReadModel\Dataset;
use App\ReadModel\DbalDatasetRepository;
use App\ReadModel\KanbanClassifier;
use App\ReadModel\TargetBranchResolver;
use App\Review\Application\Sync\Synchronizer;
use App\Review\Infrastructure\Coverage\CoverageCacheStore;
use App\Review\Infrastructure\Coverage\CoverageService;
use App\Review\Infrastructure\Git\GitMirrorService;
use App\Review\Infrastructure\Git\ProcessGitCommandRunner;
use App\Review\Infrastructure\GitLab\GitLabClientInterface;
use App\Review\Infrastructure\GitLab\GitLabException;
use App\Review\Infrastructure\GitLab\GitLabHealthService;
use App\Review\Infrastructure\GitLab\GitLabReviewActionClientInterface;
use App\Review\Infrastructure\Mercure\ApiCallActivityPublisher;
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

use function array_column;
use function count;
use function file_put_contents;
use function gzencode;
use function is_array;
use function json_decode;
use function json_encode;
use function mkdir;
use function str_contains;
use function str_ends_with;
use function sys_get_temp_dir;
use function time;
use function trim;
use function uniqid;

final class Phase4ApiTest extends TestCase
{
    private AppConfig $config;
    private Connection $connection;
    private FakeHub $hub;

    protected function setUp(): void
    {
        $this->config = TestAppConfig::create();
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

            /** @var list<array{path: string, query: array<string, int|string>}> */
            public array $rawGetHistory = [];

            public bool $returnGzip = false;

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
                $this->rawGetHistory[] = ['path' => $path, 'query' => $query];
                if ($this->returnGzip) {
                    if (($query['file_type'] ?? null) !== 'cobertura') {
                        return ['status' => 404, 'body' => '{"message":"404 Not found"}', 'seconds' => 0.01];
                    }

                    return ['status' => 200, 'body' => (string) gzencode($this->xml), 'seconds' => 0.01];
                }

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

        // 3. Gzipped GitLab report artifact (`file_type=cobertura`, `.xml.gz`) uses ?file_type=cobertura & gzdecodes
        $this->seedMr(803, 10, 83, 'sha803');
        $client->returnGzip = true;
        $client->pipelines = [['id' => 504, 'sha' => 'sha803', 'status' => 'success']];
        $client->jobs = [[
            'id' => 9003,
            'artifacts' => [
                ['file_type' => 'cobertura', 'filename' => 'cobertura-coverage.xml.gz', 'file_format' => 'gzip'],
            ],
        ]];
        $gzResp = $this->decodeJson($controller->coverage(803, Request::create('/api/mrs/803/coverage'))->getContent());
        self::assertTrue($gzResp['available']);
        self::assertArrayHasKey('src/Foo.php', is_array($gzResp['files']) ? $gzResp['files'] : []);
        $lastCall = $client->rawGetHistory[count($client->rawGetHistory) - 1];
        self::assertSame('projects/10/jobs/9003/artifacts', $lastCall['path']);
        self::assertSame(['file_type' => 'cobertura'], $lastCall['query']);
        $client->returnGzip = false;

        // 4. Missing artifact on another MR -> structured unavailable reason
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

    public function testCheckpointsPreserveSeenFilesOnSameHeadAndFullVsAbbrevBlobShas(): void
    {
        // 1. Abbreviated vs full 40-char Git blob SHA prefix matching never falsely invalidates
        $fullSha = '6423f1a538a1750aa3a6aa2fd28733365182ef9f';
        $abbrevSha = '6423f1a538';
        $otherFullSha = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
        $inv = ReviewCheckpointStore::applySelectiveInvalidation(
            [
                'src/SameFull.php' => $fullSha,
                'src/SameAbbrev.php' => $abbrevSha,
                'src/Changed.php' => $fullSha,
            ],
            [
                'src/SameFull.php' => $abbrevSha,
                'src/SameAbbrev.php' => $fullSha,
                'src/Changed.php' => $otherFullSha,
            ],
        );
        self::assertSame(
            ['src/SameFull.php' => $fullSha, 'src/SameAbbrev.php' => $abbrevSha],
            $inv['seen_files'],
        );
        self::assertSame(['src/Changed.php'], $inv['invalidated_files']);

        // 2. Real local bare mirror: currentFileBlobShas returns full 40-char SHAs matching commit manifest,
        //    AND returning to an MR at the same head_sha NEVER wipes seen_files (even for multi-commit files!)
        $runner = new ProcessGitCommandRunner();
        $tmpDir = sys_get_temp_dir() . '/cr-cp-test-' . uniqid('', true);
        $workDir = $tmpDir . '/cp-work';
        mkdir($workDir, 0775, true);
        $this->runGit($runner, $workDir, ['init', '-b', 'master']);
        $this->runGit($runner, $workDir, ['config', 'user.email', 'dev@example.test']);
        $this->runGit($runner, $workDir, ['config', 'user.name', 'Dev']);
        file_put_contents($workDir . '/a.php', "<?php\nreturn 1;\n");
        file_put_contents($workDir . '/b.php', "<?php\nreturn 1;\n");
        $this->runGit($runner, $workDir, ['add', '.']);
        $this->runGit($runner, $workDir, ['commit', '-m', 'Initial']);

        $this->runGit($runner, $workDir, ['checkout', '-b', 'feat/cp']);
        file_put_contents($workDir . '/a.php', "<?php\nreturn 2;\n");
        $this->runGit($runner, $workDir, ['add', 'a.php']);
        $this->runGit($runner, $workDir, ['commit', '-m', 'Commit 1']);

        file_put_contents($workDir . '/a.php', "<?php\nreturn 3;\n");
        file_put_contents($workDir . '/b.php', "<?php\nreturn 2;\n");
        $this->runGit($runner, $workDir, ['add', '.']);
        $this->runGit($runner, $workDir, ['commit', '-m', 'Commit 2']);
        $headSha = trim($this->runGit($runner, $workDir, ['rev-parse', 'HEAD']));

        $mirrorConfig = TestAppConfig::create(null, ['gitReposDir' => $tmpDir . '/repos']);
        $mirror = new GitMirrorService($mirrorConfig, null, $runner);
        mkdir($mirror->reposDir(), 0775, true);
        $this->runGit($runner, $workDir, ['clone', '--bare', $workDir, $mirror->repoPath(40)]);

        $currentBlobs = $mirror->currentFileBlobShas(40, $headSha, 'master');
        self::assertMatchesRegularExpression('/^[0-9a-f]{40}$/', $currentBlobs['a.php'] ?? '');
        self::assertMatchesRegularExpression('/^[0-9a-f]{40}$/', $currentBlobs['b.php'] ?? '');

        $manifest = $mirror->extractDiffManifest(40, $headSha, 'master', 'commits');
        /** @var list<array{path: string, blob_sha: string}> $c1Files */
        $c1Files = $manifest['commits'][0]['files'];
        $commit1ABlob = $c1Files[0]['blob_sha'];
        self::assertMatchesRegularExpression('/^[0-9a-f]{40}$/', $commit1ABlob);
        self::assertNotSame($commit1ABlob, $currentBlobs['a.php']);

        $this->seedMr(811, 40, 811, $headSha);
        $store = new ReviewCheckpointStore($this->connection);
        $controller = new CheckpointController(
            new DbalMergeRequestRepository($this->connection),
            new DbalDatasetRepository($this->connection),
            $store,
            $this->createFakeReviewActionClient(),
            $this->createHealthService(),
            $mirror,
        );

        // Save seen_files with Commit 1's intermediate blob SHA for a.php AND HEAD's blob SHA for b.php
        $putReq = Request::create(
            '/api/mrs/811/checkpoint',
            'PUT',
            [],
            [],
            [],
            ['HTTP_X_GITLAB_TOKEN' => 'glpat-reviewer'],
            (string) json_encode([
                'head_sha' => $headSha,
                'last_file_path' => 'b.php',
                'scroll_offset' => 180,
                'seen_files' => [
                    'a.php' => $commit1ABlob,
                    'b.php' => $currentBlobs['b.php'],
                ],
            ]),
        );
        self::assertSame(200, $controller->put(811, $putReq)->getStatusCode());

        // Reopen MR at the SAME head_sha -> BOTH seen files are preserved (0 invalidated!)
        $getReq = Request::create(
            '/api/mrs/811/checkpoint',
            'GET',
            [],
            [],
            [],
            ['HTTP_X_GITLAB_TOKEN' => 'glpat-reviewer'],
        );
        $getResp = $controller->get(811, $getReq);
        self::assertSame(200, $getResp->getStatusCode());
        $getBody = $this->decodeJson($getResp->getContent());
        /** @var array<string, mixed> $cp */
        $cp = $getBody['checkpoint'];
        self::assertSame([], $cp['invalidated_files']);
        self::assertSame(
            ['a.php' => $commit1ABlob, 'b.php' => $currentBlobs['b.php']],
            $cp['seen_files'],
        );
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
            public int $nextCreateStatus = 200;
            public string $nextCreateBody = '{"id":555,"duration":900}';

            /** @var array<string, mixed> */
            public array $lastPayload = [];

            public function createTimeEntry(string $apiToken, int $workspaceId, array $payload): array
            {
                $this->lastToken = $apiToken;
                $this->lastWorkspace = $workspaceId;
                $this->lastPayload = $payload;

                return ['status' => $this->nextCreateStatus, 'body' => $this->nextCreateBody];
            }

            public function fetchWorkspaces(string $apiToken): array
            {
                return ['status' => 200, 'body' => '[{"id":7,"name":"Eng"}]'];
            }

            public function fetchMeWithRelatedData(string $apiToken): array
            {
                $this->lastToken = $apiToken;

                return [
                    'status' => 200,
                    'body' => (string) json_encode([
                        'default_workspace_id' => 7,
                        'workspaces' => [['id' => 7, 'name' => 'Eng']],
                        'projects' => [
                            ['id' => 701, 'workspace_id' => 7, 'name' => 'cr', 'active' => true],
                            ['id' => 702, 'workspace_id' => 7, 'name' => 'archived', 'active' => false],
                        ],
                        'tags' => [['id' => 11, 'workspace_id' => 7, 'name' => 'code-review']],
                    ]),
                ];
            }
        };

        $activityPublisher = new ApiCallActivityPublisher($this->hub, 0.0);
        $controller = new TogglController($fakeToggl, $activityPublisher);

        // Missing token -> 401
        $noTok = $controller->createTimeEntry(Request::create('/api/toggl/time-entries', 'POST'));
        self::assertSame(401, $noTok->getStatusCode());

        // GET /api/toggl/metadata returns workspaces/projects/tags and publishes Toggl activity shot
        $metaReq = Request::create(
            '/api/toggl/metadata',
            'GET',
            [],
            [],
            [],
            ['HTTP_X_TOGGL_TOKEN' => 'tgl-secret-user-token'],
        );
        $metaResp = $controller->metadata($metaReq);
        self::assertSame(200, $metaResp->getStatusCode());
        $metaBody = $this->decodeJson($metaResp->getContent());
        self::assertTrue($metaBody['ok']);
        self::assertSame(7, $metaBody['default_workspace_id']);
        self::assertIsArray($metaBody['workspaces']);
        self::assertCount(1, $metaBody['workspaces']);
        self::assertIsArray($metaBody['projects']);
        self::assertCount(2, $metaBody['projects']);
        self::assertIsArray($metaBody['tags']);
        self::assertCount(1, $metaBody['tags']);
        self::assertCount(1, $this->hub->published);

        // Missing or zero workspace_id -> 400 with helpful message (never silently defaults to 1)
        $noWsReq = Request::create(
            '/api/toggl/time-entries',
            'POST',
            [],
            [],
            [],
            ['HTTP_X_TOGGL_TOKEN' => 'tgl-secret-user-token'],
            (string) json_encode(['description' => 'REC-701', 'workspace_id' => 0]),
        );
        self::assertSame(400, $controller->createTimeEntry($noWsReq)->getStatusCode());

        // Elapsed 420s rounds up to 15 min (900s), omits project_id when unset/0, uses UTC Z start
        $req = Request::create(
            '/api/toggl/time-entries',
            'POST',
            [],
            [],
            [],
            ['HTTP_X_TOGGL_TOKEN' => 'tgl-secret-user-token'],
            (string) json_encode([
                'workspace_id' => 7,
                'project_id' => 0,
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
        self::assertSame('cr-dashboard', $fakeToggl->lastPayload['created_with']);
        self::assertIsString($fakeToggl->lastPayload['start']);
        self::assertTrue(str_ends_with($fakeToggl->lastPayload['start'], 'Z'));
        self::assertArrayNotHasKey('project_id', $fakeToggl->lastPayload);
        self::assertSame(['code-review', 'backend'], $fakeToggl->lastPayload['tags']);

        // Positive numeric project_id IS included in Toggl v9 payload
        $withProjReq = Request::create(
            '/api/toggl/time-entries',
            'POST',
            [],
            [],
            [],
            ['HTTP_X_TOGGL_TOKEN' => 'tgl-secret-user-token'],
            (string) json_encode([
                'workspace_id' => 7,
                'project_id' => 701,
                'description' => 'REC-701',
                'duration_minutes' => 20,
            ]),
        );
        self::assertSame(201, $controller->createTimeEntry($withProjReq)->getStatusCode());
        self::assertSame(701, $fakeToggl->lastPayload['project_id']);

        // Upstream 403 error message is surfaced cleanly with token redacted
        $fakeToggl->nextCreateStatus = 403;
        $fakeToggl->nextCreateBody = '"User cannot access workspace with token tgl-secret-user-token"';
        $errResp = $controller->createTimeEntry($withProjReq);
        self::assertSame(403, $errResp->getStatusCode());
        $errBody = $this->decodeJson($errResp->getContent());
        self::assertFalse($errBody['ok']);
        self::assertIsString($errBody['error']);
        self::assertStringContainsString('User cannot access workspace', $errBody['error']);
        self::assertFalse(str_contains($errBody['error'], 'tgl-secret-user-token'));
        self::assertStringContainsString('[REDACTED]', $errBody['error']);
    }

    public function testExcludeUsersFiltersMrsMetricsLeaderboardAndPreservesAllUsers(): void
    {
        $now = time();
        $fakeClient = new FakeGitLabClient();
        $fakeClient->projects = [
            ['id' => 10, 'path_with_namespace' => 'group/app', 'name' => 'App', 'avatar_url' => null],
        ];
        $fakeClient->mergeRequests['opened'] = [
            [
                'id' => 901,
                'iid' => 1,
                'project_id' => 10,
                'title' => 'Alice MR',
                'description' => '',
                'author' => ['id' => 1, 'name' => 'Alice', 'username' => 'alice', 'avatar_url' => null],
                'state' => 'opened',
                'draft' => false,
                'created_at' => '2026-12-20T10:00:00Z',
                'updated_at' => '2026-12-20T12:00:00Z',
                'web_url' => 'https://gitlab.example.test/group/app/-/merge_requests/1',
                'sha' => 'sha901',
            ],
            [
                'id' => 902,
                'iid' => 2,
                'project_id' => 10,
                'title' => 'Bot MR',
                'description' => '',
                'author' => ['id' => 2, 'name' => 'Renovate Bot', 'username' => 'renovate', 'avatar_url' => null],
                'state' => 'opened',
                'draft' => false,
                'created_at' => '2026-12-20T11:00:00Z',
                'updated_at' => '2026-12-20T12:00:00Z',
                'web_url' => 'https://gitlab.example.test/group/app/-/merge_requests/2',
                'sha' => 'sha902',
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

        $datasetRepo = new DbalDatasetRepository($this->connection);
        $builder = new ApiBuilder(
            $datasetRepo,
            new MetricCalculator(),
            $this->config,
            new SyncStateStore($this->connection),
        );

        $exclude = Dataset::parseExcludeUsersParam('renovate');
        $data = $builder->build('day', $now, null, $exclude);
        /** @var list<array{id: int, username: string}> $visibleUsers */
        $visibleUsers = $data['users'];
        /** @var list<array{id: int, username: string}> $allUsers */
        $allUsers = $data['all_users'];
        /** @var list<array{id: int}> $mrs */
        $mrs = $data['mrs'];

        self::assertSame(['alice'], array_column($visibleUsers, 'username'));
        self::assertCount(2, $allUsers);
        self::assertSame([901], array_column($mrs, 'id'));
        self::assertNull($builder->buildMr(902, $now, null, $exclude));
        self::assertNotNull($builder->buildMr(901, $now, null, $exclude));

        $lb = (new LeaderboardCalculator())->compute($datasetRepo->load()->excludingUsers($exclude), $now);
        /** @var list<array{key: string, entries: list<array{rank: int, user: array{id: int}}>}> $directional */
        $directional = $lb['directional'];
        foreach ($directional as $card) {
            foreach ($card['entries'] as $entry) {
                self::assertNotSame(2, $entry['user']['id']);
            }
        }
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
        /** @var list<array<string, mixed>> $listNotes */
        $listNotes = $discs[0]['notes'];
        self::assertSame(
            'https://gitlab.example.test/group/app/-/merge_requests/820#note_101',
            $listNotes[0]['web_url'],
        );

        // POST without PAT -> 401
        $noPat = $controller->create(820, Request::create('/api/mrs/820/discussions', 'POST'));
        self::assertSame(401, $noPat->getStatusCode());

        // POST inline discussion with PAT -> 201 with GitLab note permalink web_url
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
        $createResp = $controller->create(820, $createReq);
        self::assertSame(201, $createResp->getStatusCode());
        $createBody = $this->decodeJson($createResp->getContent());
        /** @var array{notes: list<array<string, mixed>>} $createdDisc */
        $createdDisc = $createBody['discussion'];
        self::assertSame(
            'https://gitlab.example.test/group/app/-/merge_requests/820#note_102',
            $createdDisc['notes'][0]['web_url'],
        );

        // POST reply -> 201 with GitLab note permalink web_url
        $replyReq = Request::create(
            '/api/mrs/820/discussions/d-1/notes',
            'POST',
            [],
            [],
            [],
            ['HTTP_X_GITLAB_TOKEN' => 'glpat-ok'],
            (string) json_encode(['body' => 'Done!']),
        );
        $replyResp = $controller->reply(820, 'd-1', $replyReq);
        self::assertSame(201, $replyResp->getStatusCode());
        $replyBody = $this->decodeJson($replyResp->getContent());
        /** @var array<string, mixed> $replyNote */
        $replyNote = $replyBody['note'];
        self::assertSame(
            'https://gitlab.example.test/group/app/-/merge_requests/820#note_103',
            $replyNote['web_url'],
        );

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

    public function testDiscussionListPreservesRepliesOutdatedOriginalPositionGeneralAndResolvedThreads(): void
    {
        $this->seedMr(821, 10, 821, 'sha_821_new');
        $rawDiscussions = [
            // Pure system activity discussion -> skipped
            [
                'id' => 'd-sys',
                'notes' => [
                    ['id' => 200, 'system' => true, 'body' => 'added 2 commits'],
                ],
            ],
            // Outdated diff discussion (position null, original_position populated) with reviewer + author reply
            [
                'id' => 'd-outdated',
                'notes' => [
                    [
                        'id' => 201,
                        'system' => false,
                        'body' => 'Please extract an enum here.',
                        'created_at' => '2026-12-28T10:00:00Z',
                        'updated_at' => '2026-12-28T10:00:00Z',
                        'resolvable' => true,
                        'resolved' => false,
                        'position' => null,
                        'original_position' => [
                            'old_path' => 'src/Old.php',
                            'new_path' => 'src/Old.php',
                            'old_line' => null,
                            'new_line' => 42,
                            'head_sha' => 'sha_821_old',
                            'base_sha' => 'sha_base',
                            'start_sha' => 'sha_base',
                        ],
                        'author' => [
                            'id' => 2,
                            'name' => 'Reviewer',
                            'username' => 'rev',
                            'avatar_url' => '/uploads/-/system/user/avatar/2/avatar.png',
                        ],
                    ],
                    [
                        'id' => 202,
                        'system' => false,
                        'body' => 'Done in latest commit.',
                        'created_at' => '2026-12-28T11:00:00Z',
                        'updated_at' => '2026-12-28T11:00:00Z',
                        'resolvable' => true,
                        'resolved' => false,
                        'author' => ['id' => 3, 'name' => 'Author', 'username' => 'auth', 'avatar_url' => null],
                    ],
                ],
            ],
            // General MR discussion (no position) + resolved with reply
            [
                'id' => 'd-general',
                'notes' => [
                    [
                        'id' => 203,
                        'system' => false,
                        'body' => 'Overall looks great!',
                        'created_at' => '2026-12-28T12:00:00Z',
                        'updated_at' => '2026-12-28T12:00:00Z',
                        'resolvable' => true,
                        'resolved' => true,
                        'author' => ['id' => 2, 'name' => 'Reviewer', 'username' => 'rev', 'avatar_url' => null],
                    ],
                    [
                        'id' => 204,
                        'system' => false,
                        'body' => 'Thanks!',
                        'created_at' => '2026-12-28T12:05:00Z',
                        'updated_at' => '2026-12-28T12:05:00Z',
                        'resolvable' => true,
                        'resolved' => true,
                        'author' => ['id' => 3, 'name' => 'Author', 'username' => 'auth', 'avatar_url' => null],
                    ],
                ],
            ],
        ];
        $encoded = (string) json_encode($rawDiscussions);
        $client = new class ($encoded) implements GitLabReviewActionClientInterface {
            public function __construct(private readonly string $body)
            {
            }

            public function verifyPersonalUser(string $personalToken): array
            {
                return [
                    'status' => 200,
                    'body' => '{"id":2,"name":"Bob","username":"bob"}',
                    'seconds' => 0.01,
                ];
            }

            public function fetchMergeRequest(int $projectId, int $iid, string $personalToken): array
            {
                return ['status' => 200, 'body' => '{"state":"opened"}', 'seconds' => 0.01];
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
                return ['status' => 200, 'body' => $this->body, 'seconds' => 0.01];
            }

            public function createInlineDiscussion(
                int $projectId,
                int $iid,
                string $personalToken,
                array $payload,
            ): array {
                return ['status' => 201, 'body' => '{}', 'seconds' => 0.01];
            }

            public function replyToDiscussion(
                int $projectId,
                int $iid,
                string $discussionId,
                string $personalToken,
                string $body,
            ): array {
                return ['status' => 201, 'body' => '{}', 'seconds' => 0.01];
            }

            public function updateDiscussionNote(
                int $projectId,
                int $iid,
                string $discussionId,
                string $noteId,
                string $personalToken,
                string $body,
            ): array {
                return ['status' => 200, 'body' => '{}', 'seconds' => 0.01];
            }

            public function deleteDiscussionNote(
                int $projectId,
                int $iid,
                string $discussionId,
                string $noteId,
                string $personalToken,
            ): array {
                return ['status' => 204, 'body' => '', 'seconds' => 0.01];
            }

            public function resolveDiscussion(
                int $projectId,
                int $iid,
                string $discussionId,
                string $personalToken,
                bool $resolved,
            ): array {
                return ['status' => 200, 'body' => '{}', 'seconds' => 0.01];
            }
        };

        $this->connection->executeStatement(
            "INSERT INTO users (id, name, username, avatar_url)
             VALUES (3, 'Author', 'auth', 'https://gitlab.example.test/uploads/user/3.png')
             ON CONFLICT(id) DO UPDATE SET avatar_url = excluded.avatar_url",
        );

        $controller = new DiscussionController(
            new DbalMergeRequestRepository($this->connection),
            $client,
            $this->createHealthService(),
            $this->connection,
        );
        $resp = $controller->list(821, Request::create('/api/mrs/821/discussions', 'GET'));
        self::assertSame(200, $resp->getStatusCode());
        $body = $this->decodeJson($resp->getContent());
        /** @var list<array<string, mixed>> $discs */
        $discs = $body['discussions'];
        self::assertCount(2, $discs);

        self::assertSame('d-outdated', $discs[0]['id']);
        self::assertSame('src/Old.php', $discs[0]['file_path']);
        self::assertSame(42, $discs[0]['new_line']);
        self::assertSame('sha_821_old', $discs[0]['head_sha']);
        self::assertFalse($discs[0]['resolved']);
        /** @var array<string, mixed> $pos */
        $pos = $discs[0]['position'];
        self::assertSame('src/Old.php', $pos['new_path']);
        /** @var list<array<string, mixed>> $outdatedNotes */
        $outdatedNotes = $discs[0]['notes'];
        self::assertCount(2, $outdatedNotes);
        self::assertSame('Done in latest commit.', $outdatedNotes[1]['body']);
        /** @var array<string, mixed> $n0Author */
        $n0Author = $outdatedNotes[0]['author'];
        /** @var array<string, mixed> $n1Author */
        $n1Author = $outdatedNotes[1]['author'];
        self::assertSame(
            'https://gitlab.example.test/uploads/-/system/user/avatar/2/avatar.png',
            $n0Author['avatar_url'],
        );
        self::assertSame('https://gitlab.example.test/uploads/user/3.png', $n1Author['avatar_url']);

        self::assertSame('d-general', $discs[1]['id']);
        self::assertNull($discs[1]['file_path']);
        self::assertNull($discs[1]['position']);
        self::assertTrue($discs[1]['resolved']);
        /** @var list<array<string, mixed>> $genNotes */
        $genNotes = $discs[1]['notes'];
        self::assertCount(2, $genNotes);
        self::assertSame('Thanks!', $genNotes[1]['body']);
    }

    public function testDiscussionCreateUsesCallerPersonalPatAndSurfaces403ScopeWithRedaction(): void
    {
        $this->seedMr(821, 10, 821, 'sha_821');
        $capturedToken = '';
        $secretPat = 'glpat-personal-readonly-9999';

        $client = new class ($capturedToken) implements GitLabReviewActionClientInterface {
            public function __construct(public string &$capturedToken)
            {
            }

            public function verifyPersonalUser(string $personalToken): array
            {
                return ['status' => 200, 'body' => '{}', 'seconds' => 0.01];
            }

            public function fetchMergeRequest(int $projectId, int $iid, string $personalToken): array
            {
                return ['status' => 200, 'body' => '{"state":"opened"}', 'seconds' => 0.01];
            }

            public function approveMergeRequest(int $projectId, int $iid, string $personalToken): array
            {
                return ['status' => 200, 'body' => '{}', 'seconds' => 0.01];
            }

            public function requestChangesMergeRequest(
                int $projectId,
                int $iid,
                string $personalToken,
                string $note = '',
            ): array {
                return ['status' => 200, 'body' => '{}', 'seconds' => 0.01];
            }

            public function fetchMergeRequestDiscussions(
                int $projectId,
                int $iid,
                null|string $personalToken = null,
            ): array {
                return ['status' => 200, 'body' => '[]', 'seconds' => 0.01];
            }

            public function createInlineDiscussion(
                int $projectId,
                int $iid,
                string $personalToken,
                array $payload,
            ): array {
                $this->capturedToken = $personalToken;

                return [
                    'status' => 403,
                    'body' => (string) json_encode([
                        'error' => 'insufficient_scope',
                        'error_description' => 'The request requires higher privileges for ' . $personalToken,
                        'scope' => 'api',
                    ]),
                    'seconds' => 0.01,
                ];
            }

            public function replyToDiscussion(
                int $projectId,
                int $iid,
                string $discussionId,
                string $personalToken,
                string $body,
            ): array {
                return ['status' => 403, 'body' => '{"message":"403 Forbidden"}', 'seconds' => 0.01];
            }

            public function resolveDiscussion(
                int $projectId,
                int $iid,
                string $discussionId,
                string $personalToken,
                bool $resolved,
            ): array {
                return ['status' => 200, 'body' => '{}', 'seconds' => 0.01];
            }

            public function updateDiscussionNote(
                int $projectId,
                int $iid,
                string $discussionId,
                string $noteId,
                string $personalToken,
                string $body,
            ): array {
                return ['status' => 200, 'body' => '{}', 'seconds' => 0.01];
            }

            public function deleteDiscussionNote(
                int $projectId,
                int $iid,
                string $discussionId,
                string $noteId,
                string $personalToken,
            ): array {
                return ['status' => 204, 'body' => '', 'seconds' => 0.01];
            }
        };

        $controller = new DiscussionController(
            new DbalMergeRequestRepository($this->connection),
            $client,
            $this->createHealthService(),
        );
        $req = Request::create(
            '/api/mrs/821/discussions',
            'POST',
            [],
            [],
            [],
            ['HTTP_X_GITLAB_TOKEN' => $secretPat],
            (string) json_encode(['body' => 'Please extract helper', 'file_path' => 'src/App.php', 'new_line' => 12]),
        );

        $resp = $controller->create(821, $req);
        self::assertSame($secretPat, $capturedToken);
        self::assertSame(403, $resp->getStatusCode());
        $body = $this->decodeJson($resp->getContent());
        self::assertFalse($body['ok']);
        self::assertTrue($body['auth_error']);
        self::assertSame('insufficient_scope', $body['error_code']);
        self::assertSame('api', $body['required_scope']);
        self::assertIsString($body['error']);
        self::assertStringContainsString('insufficient_scope', $body['error']);
        self::assertStringContainsString('requires "api" scope', $body['error']);
        self::assertStringNotContainsString($secretPat, $body['error']);
        self::assertStringContainsString('[REDACTED]', $body['error']);
    }

    public function testDiffManifestLazilyBackfillsNullDescriptionAndDoesNotRefetchEmpty(): void
    {
        $tmpDir = sys_get_temp_dir() . '/cr-diff-desc-test-' . uniqid('', true);
        $workDir = $tmpDir . '/work';
        $reposDir = $tmpDir . '/repos';
        mkdir($workDir, 0775, true);
        mkdir($reposDir, 0775, true);

        $runner = new ProcessGitCommandRunner();

        $this->runGit($runner, $workDir, ['init', '-b', 'master']);
        $this->runGit($runner, $workDir, ['config', 'user.name', 'Test Author']);
        $this->runGit($runner, $workDir, ['config', 'user.email', 'test@example.test']);
        file_put_contents($workDir . '/app.php', "<?php\nreturn 1;\n");
        $this->runGit($runner, $workDir, ['add', '.']);
        $this->runGit($runner, $workDir, ['commit', '-m', 'chore: init']);
        $this->runGit($runner, $workDir, ['checkout', '-b', 'feat/desc']);
        file_put_contents($workDir . '/app.php', "<?php\nreturn 2;\n");
        $this->runGit($runner, $workDir, ['add', '.']);
        $this->runGit($runner, $workDir, ['commit', '-m', 'feat: bump return value']);
        $headSha = trim($this->runGit($runner, $workDir, ['rev-parse', 'HEAD']));
        $this->runGit($runner, $tmpDir, ['clone', '--bare', $workDir, $reposDir . '/10.git']);

        $this->seedMr(831, 10, 83, $headSha);
        $this->seedMr(832, 10, 84, $headSha);
        $this->seedMr(833, 10, 85, $headSha);
        $this->connection->executeStatement('UPDATE merge_requests SET description = NULL WHERE id IN (831, 832, 833)');

        $fakeClient = new FakeGitLabClient();
        $fakeClient->mergeRequestByIid[83] = ['id' => 831, 'iid' => 83, 'description' => "## Hello\nBackfilled!"];
        $fakeClient->mergeRequestByIid[84] = ['id' => 832, 'iid' => 84, 'description' => ''];
        // MR 85 intentionally missing in FakeGitLabClient -> throws GitLabException (offline resilience!)

        $mirrorConfig = TestAppConfig::create(null, ['gitReposDir' => $reposDir]);
        $controller = new DiffController(
            new DbalMergeRequestRepository($this->connection),
            new DbalDatasetRepository($this->connection),
            new GitMirrorService($mirrorConfig, null, $runner),
            new KanbanClassifier(),
            $fakeClient,
        );

        // 1. MR 831: NULL in DB -> fetched once from GitLab, returned & saved in Postgres
        $resp1 = $controller->diff(831, Request::create('/api/mrs/831/diff?manifest=1&mode=commits'));
        self::assertSame(200, $resp1->getStatusCode());
        $body1 = $this->decodeJson($resp1->getContent());
        self::assertSame("## Hello\nBackfilled!", $body1['description']);
        self::assertSame(1, $fakeClient->mergeRequestCalls);

        // Second call hits DB without calling GitLab again
        $resp1Again = $controller->diff(831, Request::create('/api/mrs/831/diff?manifest=1&mode=commits'));
        self::assertSame("## Hello\nBackfilled!", $this->decodeJson($resp1Again->getContent())['description']);
        self::assertSame(1, $fakeClient->mergeRequestCalls);

        // 2. MR 832: empty description from GitLab -> stored as '' (not NULL) so never re-fetched!
        $resp2 = $controller->diff(832, Request::create('/api/mrs/832/diff?manifest=1&mode=commits'));
        self::assertSame('', $this->decodeJson($resp2->getContent())['description']);
        self::assertSame(2, $fakeClient->mergeRequestCalls);
        $stored832 = (new DbalMergeRequestRepository($this->connection))->findById(832);
        self::assertNotNull($stored832);
        self::assertSame('', $stored832['description']);

        $resp2Again = $controller->diff(832, Request::create('/api/mrs/832/diff?manifest=1&mode=commits'));
        self::assertSame('', $this->decodeJson($resp2Again->getContent())['description']);
        self::assertSame(2, $fakeClient->mergeRequestCalls);

        // 3. MR 833: GitLab error during lazy backfill never breaks diff loading!
        $resp3 = $controller->diff(833, Request::create('/api/mrs/833/diff?manifest=1&mode=commits'));
        self::assertSame(200, $resp3->getStatusCode());
        $body3 = $this->decodeJson($resp3->getContent());
        self::assertSame('', $body3['description']);
        self::assertSame(1, $body3['total_files']);

        // 4. GET /api/mrs/{id}/file-lines returns exact lines from bare mirror and validates inputs
        $linesResp = $controller->fileLines(
            831,
            Request::create('/api/mrs/831/file-lines?sha=' . $headSha . '&path=app.php&from=1&to=2'),
        );
        self::assertSame(200, $linesResp->getStatusCode());
        $linesBody = $this->decodeJson($linesResp->getContent());
        self::assertSame(2, $linesBody['total_lines']);
        self::assertSame([
            ['line' => 1, 'text' => '<?php'],
            ['line' => 2, 'text' => 'return 2;'],
        ], $linesBody['lines']);

        $badShaResp = $controller->fileLines(
            831,
            Request::create('/api/mrs/831/file-lines?sha=bad!&path=app.php&from=1&to=2'),
        );
        self::assertSame(400, $badShaResp->getStatusCode());

        $badPathResp = $controller->fileLines(
            831,
            Request::create('/api/mrs/831/file-lines?sha=' . $headSha . '&path=../secret&from=1&to=2'),
        );
        self::assertSame(400, $badPathResp->getStatusCode());
    }

    public function testDiscussionNoteUpdateAndDeleteEndpoints(): void
    {
        $this->seedMr(822, 10, 822, 'sha_822');
        $secretPat = 'glpat-note-edit-secret-42';

        $client = new class implements GitLabReviewActionClientInterface {
            public string $lastToken = '';
            public string $lastBody = '';
            public int $nextUpdateStatus = 200;
            public string $nextUpdateBody = '';
            public int $nextDeleteStatus = 204;
            public string $nextDeleteBody = '';

            public function verifyPersonalUser(string $personalToken): array
            {
                return ['status' => 200, 'body' => '{}', 'seconds' => 0.01];
            }

            public function fetchMergeRequest(int $projectId, int $iid, string $personalToken): array
            {
                return ['status' => 200, 'body' => '{"state":"opened"}', 'seconds' => 0.01];
            }

            public function approveMergeRequest(int $projectId, int $iid, string $personalToken): array
            {
                return ['status' => 200, 'body' => '{}', 'seconds' => 0.01];
            }

            public function requestChangesMergeRequest(
                int $projectId,
                int $iid,
                string $personalToken,
                string $note = '',
            ): array {
                return ['status' => 200, 'body' => '{}', 'seconds' => 0.01];
            }

            public function fetchMergeRequestDiscussions(
                int $projectId,
                int $iid,
                null|string $personalToken = null,
            ): array {
                return ['status' => 200, 'body' => '[]', 'seconds' => 0.01];
            }

            public function createInlineDiscussion(
                int $projectId,
                int $iid,
                string $personalToken,
                array $payload,
            ): array {
                return ['status' => 201, 'body' => '{}', 'seconds' => 0.01];
            }

            public function replyToDiscussion(
                int $projectId,
                int $iid,
                string $discussionId,
                string $personalToken,
                string $body,
            ): array {
                return ['status' => 201, 'body' => '{}', 'seconds' => 0.01];
            }

            public function resolveDiscussion(
                int $projectId,
                int $iid,
                string $discussionId,
                string $personalToken,
                bool $resolved,
            ): array {
                return ['status' => 200, 'body' => '{}', 'seconds' => 0.01];
            }

            public function updateDiscussionNote(
                int $projectId,
                int $iid,
                string $discussionId,
                string $noteId,
                string $personalToken,
                string $body,
            ): array {
                $this->lastToken = $personalToken;
                $this->lastBody = $body;

                if ($this->nextUpdateStatus >= 200 && $this->nextUpdateStatus < 300) {
                    return [
                        'status' => $this->nextUpdateStatus,
                        'body' => (string) json_encode([
                            'id' => (int) $noteId,
                            'body' => $body,
                            'created_at' => '2026-12-22T10:00:00Z',
                            'updated_at' => '2026-12-22T12:15:00Z',
                            'author' => ['id' => 2, 'name' => 'Bob', 'username' => 'bob', 'avatar_url' => null],
                        ]),
                        'seconds' => 0.01,
                    ];
                }

                return ['status' => $this->nextUpdateStatus, 'body' => $this->nextUpdateBody, 'seconds' => 0.01];
            }

            public function deleteDiscussionNote(
                int $projectId,
                int $iid,
                string $discussionId,
                string $noteId,
                string $personalToken,
            ): array {
                $this->lastToken = $personalToken;

                return ['status' => $this->nextDeleteStatus, 'body' => $this->nextDeleteBody, 'seconds' => 0.01];
            }
        };

        $controller = new DiscussionController(
            new DbalMergeRequestRepository($this->connection),
            $client,
            $this->createHealthService(),
        );

        // 1. Missing PAT -> 401 on both PUT and DELETE
        self::assertSame(401, $controller->updateNote(
            822,
            'd-1',
            '101',
            Request::create('/api/mrs/822/discussions/d-1/notes/101', 'PUT', [], [], [], [], '{"body":"edited"}'),
        )->getStatusCode());
        self::assertSame(401, $controller->deleteNote(
            822,
            'd-1',
            '101',
            Request::create('/api/mrs/822/discussions/d-1/notes/101', 'DELETE'),
        )->getStatusCode());

        // 2. Empty body on PUT -> 400
        $emptyReq = Request::create(
            '/api/mrs/822/discussions/d-1/notes/101',
            'PUT',
            [],
            [],
            [],
            ['HTTP_X_GITLAB_TOKEN' => $secretPat],
            (string) json_encode(['body' => '   ']),
        );
        self::assertSame(400, $controller->updateNote(822, 'd-1', '101', $emptyReq)->getStatusCode());

        // 3. Successful PUT updates body & returns web_url + updated_at
        $editReq = Request::create(
            '/api/mrs/822/discussions/d-1/notes/101',
            'PUT',
            [],
            [],
            [],
            ['HTTP_X_GITLAB_TOKEN' => $secretPat],
            (string) json_encode(['body' => 'Refined suggestion']),
        );
        $editResp = $controller->updateNote(822, 'd-1', '101', $editReq);
        self::assertSame(200, $editResp->getStatusCode());
        self::assertSame($secretPat, $client->lastToken);
        self::assertSame('Refined suggestion', $client->lastBody);
        $editBody = $this->decodeJson($editResp->getContent());
        self::assertTrue($editBody['ok']);
        /** @var array<string, mixed> $updatedNote */
        $updatedNote = $editBody['note'];
        self::assertSame('101', $updatedNote['id']);
        self::assertSame('Refined suggestion', $updatedNote['body']);
        self::assertSame('2026-12-22T12:15:00Z', $updatedNote['updated_at']);
        self::assertSame(
            'https://gitlab.example.test/group/app/-/merge_requests/822#note_101',
            $updatedNote['web_url'],
        );

        // 4. Upstream 403 on PUT surfaces real error detail with PAT redacted
        $client->nextUpdateStatus = 403;
        $client->nextUpdateBody = (string) json_encode([
            'message' => '403 Forbidden for token ' . $secretPat,
        ]);
        $forbResp = $controller->updateNote(822, 'd-1', '101', $editReq);
        self::assertSame(403, $forbResp->getStatusCode());
        $forbBody = $this->decodeJson($forbResp->getContent());
        self::assertTrue($forbBody['auth_error']);
        self::assertIsString($forbBody['error']);
        self::assertStringContainsString('403 Forbidden', $forbBody['error']);
        self::assertFalse(str_contains($forbBody['error'], $secretPat));
        self::assertStringContainsString('[REDACTED]', $forbBody['error']);

        // 5. Successful DELETE returns 200 { ok: true, discussion_id, note_id }
        $delReq = Request::create(
            '/api/mrs/822/discussions/d-1/notes/101',
            'DELETE',
            [],
            [],
            [],
            ['HTTP_X_GITLAB_TOKEN' => $secretPat],
        );
        $delResp = $controller->deleteNote(822, 'd-1', '101', $delReq);
        self::assertSame(200, $delResp->getStatusCode());
        $delBody = $this->decodeJson($delResp->getContent());
        self::assertTrue($delBody['ok']);
        self::assertSame('d-1', $delBody['discussion_id']);
        self::assertSame('101', $delBody['note_id']);

        // 6. Transport failure (status 0) on DELETE classifies as VPN down (503)
        $client->nextDeleteStatus = 0;
        $client->nextDeleteBody = 'Could not resolve host';
        $vpnResp = $controller->deleteNote(822, 'd-1', '101', $delReq);
        self::assertSame(503, $vpnResp->getStatusCode());
        $vpnBody = $this->decodeJson($vpnResp->getContent());
        self::assertTrue($vpnBody['vpn_down']);
    }

    public function testStackedMrDiffsOnlyChildCommitsResolvesTargetMrAndBackfillsBranches(): void
    {
        // 1. Create a real bare Git mirror with master -> feature/parent (P1, P2) -> feature/child (C1)
        $runner = new ProcessGitCommandRunner();
        $workDir = sys_get_temp_dir() . '/cr-stacked-' . uniqid('', true);
        mkdir($workDir, 0775, true);
        $this->runGit($runner, $workDir, ['init', '-b', 'master']);
        $this->runGit($runner, $workDir, ['config', 'user.name', 'Test User']);
        $this->runGit($runner, $workDir, ['config', 'user.email', 'test@example.test']);

        file_put_contents($workDir . '/base.php', "<?php\nreturn 'base';\n");
        $this->runGit($runner, $workDir, ['add', 'base.php']);
        $this->runGit($runner, $workDir, ['commit', '-m', 'Base commit on master']);

        $this->runGit($runner, $workDir, ['checkout', '-b', 'feature/parent']);
        file_put_contents($workDir . '/parent.php', "<?php\nreturn 'parent-1';\n");
        $this->runGit($runner, $workDir, ['add', 'parent.php']);
        $this->runGit($runner, $workDir, ['commit', '-m', 'Parent commit P1']);
        file_put_contents($workDir . '/parent.php', "<?php\nreturn 'parent-2';\n");
        $this->runGit($runner, $workDir, ['add', 'parent.php']);
        $this->runGit($runner, $workDir, ['commit', '-m', 'Parent commit P2']);
        $parentHeadSha = trim($this->runGit($runner, $workDir, ['rev-parse', 'HEAD']));

        $this->runGit($runner, $workDir, ['checkout', '-b', 'feature/child']);
        file_put_contents($workDir . '/child.php', "<?php\nreturn 'child-only';\n");
        $this->runGit($runner, $workDir, ['add', 'child.php']);
        $this->runGit($runner, $workDir, ['commit', '-m', 'Child commit C1']);
        $childHeadSha = trim($this->runGit($runner, $workDir, ['rev-parse', 'HEAD']));

        // Advance feature/parent by 1 extra commit P3 to verify commitsBehindTarget against feature/parent
        $this->runGit($runner, $workDir, ['checkout', 'feature/parent']);
        file_put_contents($workDir . '/parent.php', "<?php\nreturn 'parent-3';\n");
        $this->runGit($runner, $workDir, ['add', 'parent.php']);
        $this->runGit($runner, $workDir, ['commit', '-m', 'Parent commit P3']);

        $mirror = new GitMirrorService($this->config, null, $runner);
        mkdir($mirror->reposDir(), 0775, true);
        $barePath = $mirror->repoPath(30);
        $this->runGit($runner, $workDir, ['clone', '--bare', $workDir, $barePath]);

        // 2. Commit-by-commit manifest for feature/child targeting feature/parent -> ONLY C1 & child.php!
        $commitsManifest = $mirror->extractDiffManifest(30, $childHeadSha, 'feature/parent', 'commits');
        self::assertSame($parentHeadSha, $commitsManifest['base_sha']);
        self::assertCount(1, $commitsManifest['commits']);
        self::assertSame('Child commit C1', $commitsManifest['commits'][0]['title']);
        /** @var list<array{path: string}> $c1Files */
        $c1Files = $commitsManifest['commits'][0]['files'];
        self::assertSame(['child.php'], array_column($c1Files, 'path'));

        // Squashed manifest for feature/child targeting feature/parent -> ONLY child.php (NO parent.php!)
        $squashedManifest = $mirror->extractDiffManifest(30, $childHeadSha, 'feature/parent', 'squashed');
        self::assertSame($parentHeadSha, $squashedManifest['base_sha']);
        /** @var list<array{path: string}> $sqFiles */
        $sqFiles = $squashedManifest['files'];
        self::assertSame(['child.php'], array_column($sqFiles, 'path'));

        // commitsBehindTarget against feature/parent = 1 (P3), NOT master's count!
        self::assertSame(1, $mirror->commitsBehindTarget(30, $childHeadSha, 'feature/parent'));

        // Fallback base SHA still diffs cleanly even when target branch ref is removed from bare mirror
        $this->runGit($runner, $barePath, ['branch', '-D', 'feature/parent']);
        $fallbackDiff = $mirror->extractDiffManifest(
            30,
            $childHeadSha,
            'feature/parent',
            'commits',
            [],
            4,
            $parentHeadSha,
        );
        self::assertSame($parentHeadSha, $fallbackDiff['base_sha']);
        self::assertCount(1, $fallbackDiff['commits']);
        self::assertSame('Child commit C1', $fallbackDiff['commits'][0]['title']);

        // 3. TargetBranchResolver + ApiBuilder + DiffController integration (including lazy branch backfill)
        self::assertFalse(TargetBranchResolver::isNonDefaultTarget('master', null));
        self::assertFalse(TargetBranchResolver::isNonDefaultTarget('main', 'main'));
        self::assertTrue(TargetBranchResolver::isNonDefaultTarget('feature/parent', 'master'));

        (new DbalProjectRepository($this->connection))->upsert([
            'id' => 30,
            'path_with_namespace' => 'group/stacked',
            'name' => 'Stacked',
            'avatar_url' => null,
            'default_branch' => 'master',
        ]);
        (new DbalUserRepository($this->connection))->upsert([
            'id' => 1,
            'name' => 'Alice',
            'username' => 'alice',
            'avatar_url' => null,
        ]);
        $mrRepo = new DbalMergeRequestRepository($this->connection);
        $now = time();
        // Parent MR targeting master
        $mrRepo->upsert([
            'id' => 940,
            'iid' => 94,
            'project_id' => 30,
            'title' => 'REC-94 - Parent MR',
            'description' => 'Parent desc',
            'author_id' => 1,
            'state' => 'opened',
            'draft' => 0,
            'created_at' => $now - 7200,
            'merged_at' => null,
            'closed_at' => null,
            'updated_at' => $now - 100,
            'web_url' => 'https://gitlab.example.test/group/stacked/-/merge_requests/94',
            'merge_status' => 'can_be_merged',
            'has_conflicts' => 0,
            'labels' => '[]',
            'head_sha' => $parentHeadSha,
            'target_branch' => 'master',
            'source_branch' => 'feature/parent',
            'commits_behind_target' => 0,
        ]);
        // Child MR with NULL branches initially to verify lazy backfill via DiffController
        $mrRepo->upsert([
            'id' => 941,
            'iid' => 95,
            'project_id' => 30,
            'title' => 'REC-95 - Child MR',
            'description' => 'Child desc',
            'author_id' => 1,
            'state' => 'opened',
            'draft' => 0,
            'created_at' => $now - 3600,
            'merged_at' => null,
            'closed_at' => null,
            'updated_at' => $now,
            'web_url' => 'https://gitlab.example.test/group/stacked/-/merge_requests/95',
            'merge_status' => 'can_be_merged',
            'has_conflicts' => 0,
            'labels' => '[]',
            'head_sha' => $childHeadSha,
            'target_branch' => null,
            'source_branch' => null,
            'commits_behind_target' => 0,
        ]);

        $fakeGitLab = new FakeGitLabClient();
        $fakeGitLab->mergeRequestByIid[95] = [
            'id' => 941,
            'iid' => 95,
            'description' => 'Child desc',
            'target_branch' => 'feature/parent',
            'source_branch' => 'feature/child',
            'diff_refs' => ['base_sha' => $parentHeadSha],
        ];

        $datasetRepo = new DbalDatasetRepository($this->connection);
        $diffController = new DiffController(
            $mrRepo,
            $datasetRepo,
            $mirror,
            new KanbanClassifier(),
            $fakeGitLab,
        );
        $diffResp = $diffController->diff(941, Request::create('/api/mrs/941/diff?manifest=1&mode=commits'));
        self::assertSame(200, $diffResp->getStatusCode());
        $diffBody = $this->decodeJson($diffResp->getContent());
        self::assertTrue($diffBody['is_non_default_target']);
        self::assertSame('feature/parent', $diffBody['target_branch']);
        self::assertSame('feature/child', $diffBody['source_branch']);
        /** @var array{id: int, iid: int, title: string} $diffTargetMr */
        $diffTargetMr = $diffBody['target_mr'];
        self::assertSame(940, $diffTargetMr['id']);
        self::assertSame(94, $diffTargetMr['iid']);
        /** @var list<array{title: string}> $diffCommits */
        $diffCommits = $diffBody['commits'];
        self::assertCount(1, $diffCommits);
        self::assertSame('Child commit C1', $diffCommits[0]['title']);

        // ApiBuilder now reflects backfilled branches + target_mr across /api/data, /api/mr/{id}, and /api/kanban
        $builder = new ApiBuilder(
            $datasetRepo,
            new MetricCalculator(),
            $this->config,
            new SyncStateStore($this->connection),
        );
        $childApi = $builder->buildMr(941, $now);
        self::assertNotNull($childApi);
        self::assertTrue($childApi['is_non_default_target']);
        self::assertSame('feature/parent', $childApi['target_branch']);
        /** @var array{id: int, iid: int} $apiTargetMr */
        $apiTargetMr = $childApi['target_mr'];
        self::assertSame(940, $apiTargetMr['id']);
        self::assertSame(94, $apiTargetMr['iid']);

        $parentApi = $builder->buildMr(940, $now);
        self::assertNotNull($parentApi);
        self::assertFalse($parentApi['is_non_default_target']);
        self::assertNull($parentApi['target_mr']);
    }

    public function testPipelineStatusControllerRefreshesDbBroadcastsMercureAndClassifiesVpnDown(): void
    {
        $this->seedMr(881, 10, 881, 'sha881');

        $pipelinesRepo = new DbalPipelineRepository($this->connection);
        $pipelinesRepo->upsertPipeline([
            'id' => 6001,
            'merge_request_id' => 881,
            'status' => 'running',
            'created_at' => time() - 120,
            'updated_at' => time() - 30,
            'web_url' => 'https://gitlab.example.test/group/app/-/pipelines/6001',
        ]);

        $client = new class implements GitLabClientInterface {
            /** @var list<array<string, mixed>> */
            public array $pipelines = [];

            /** @var list<array<string, mixed>> */
            public array $jobs = [];

            public bool $failNetwork = false;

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
                if ($this->failNetwork) {
                    throw new GitLabException('Could not resolve host gitlab.example.test', 0);
                }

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
                return ['status' => 404, 'body' => '', 'seconds' => 0.01];
            }
        };

        $settingsStore = new SettingsStore($this->connection);
        $healthService = new GitLabHealthService(
            $client,
            new RuntimeConfig(
                $this->config,
                $settingsStore,
                new SecretCipher('test-secret-key'),
            ),
            $settingsStore,
            $this->hub,
        );

        $controller = new PipelineStatusController(
            new DbalMergeRequestRepository($this->connection),
            $pipelinesRepo,
            new DbalDatasetRepository($this->connection),
            $client,
            $healthService,
            $this->hub,
        );

        // 1. Transition from running -> success updates DB and publishes Mercure `changed` event
        $client->pipelines = [[
            'id' => 6001,
            'status' => 'success',
            'created_at' => '2026-12-29T10:00:00Z',
            'updated_at' => '2026-12-29T10:05:00Z',
            'web_url' => 'https://gitlab.example.test/group/app/-/pipelines/6001',
        ]];
        $client->jobs = [
            ['id' => 7001, 'status' => 'success', 'allow_failure' => false],
        ];

        $this->hub->published = [];
        $resp = $controller->status(881);
        self::assertSame(200, $resp->getStatusCode());
        $body = $this->decodeJson($resp->getContent());
        self::assertTrue($body['ok']);
        self::assertTrue($body['changed']);
        self::assertSame(6001, $body['pipeline_id']);
        self::assertIsArray($body['pipeline']);
        self::assertSame('success', $body['pipeline']['status']);
        self::assertSame('check', $body['pipeline']['indicator']);
        self::assertSame('https://gitlab.example.test/group/app/-/pipelines/6001', $body['pipeline_url']);

        $publishedChangeEvents = 0;
        foreach ($this->hub->published as $update) {
            $payload = $update['data'];
            if (($payload['type'] ?? null) === 'changed' && ($payload['mr_id'] ?? null) === 881) {
                $publishedChangeEvents++;
            }
        }
        self::assertSame(1, $publishedChangeEvents);

        // 2. Second poll with unchanged status returns changed=false and emits no duplicate Mercure `changed`
        $this->hub->published = [];
        $second = $this->decodeJson($controller->status(881)->getContent());
        self::assertTrue($second['ok']);
        self::assertFalse($second['changed']);
        foreach ($this->hub->published as $update) {
            self::assertNotSame('changed', $update['data']['type'] ?? null);
        }

        // 3. Network/VPN error returns 503 with vpn_down=true
        $client->failNetwork = true;
        $vpnResp = $controller->status(881);
        self::assertSame(503, $vpnResp->getStatusCode());
        $vpnBody = $this->decodeJson($vpnResp->getContent());
        self::assertFalse($vpnBody['ok']);
        self::assertTrue($vpnBody['vpn_down']);
    }

    public function testCoverageServiceAutoResolvesEarlyJobAndBypassesNegativeCacheOnFinishAndRefresh(): void
    {
        $this->seedMr(882, 10, 882, 'sha882');

        $coberturaXml = '<coverage><packages><package><classes><class filename="src/AutoResolve.php">'
            . '<lines><line number="5" hits="2"/><line number="6" hits="0"/></lines>'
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

        // 1. No pipelines yet -> unavailable and NOT permanently cached
        $client->pipelines = [];
        $emptyResp = $this->decodeJson(
            $controller->coverage(882, Request::create('/api/mrs/882/coverage'))->getContent(),
        );
        self::assertFalse($emptyResp['available']);
        self::assertNull($cache->find(10, 'sha882'));

        // 2. Running pipeline with no Cobertura job yet -> unavailable and NOT cached
        $client->pipelines = [['id' => 6101, 'sha' => 'sha882', 'status' => 'running']];
        $client->jobs = [['id' => 8101, 'status' => 'running', 'artifacts' => []]];
        $runningResp = $this->decodeJson(
            $controller->coverage(882, Request::create('/api/mrs/882/coverage'))->getContent(),
        );
        self::assertFalse($runningResp['available']);
        self::assertNull($cache->find(10, 'sha882'));

        // 3. While pipeline is STILL running, Cobertura test job finishes early -> immediately available!
        $client->jobs = [[
            'id' => 8102,
            'status' => 'success',
            'artifacts' => [['file_type' => 'cobertura', 'filename' => 'coverage/cobertura.xml']],
        ]];
        $earlyResp = $this->decodeJson(
            $controller->coverage(882, Request::create('/api/mrs/882/coverage'))->getContent(),
        );
        self::assertTrue($earlyResp['available']);
        self::assertSame(1, $client->rawGetCalls);

        // 4. Separate SHA: finished pipeline with missing artifact caches negative result,
        //    but ?refresh=1 bypasses that negative cache and picks up newly uploaded artifact.
        $this->seedMr(883, 10, 883, 'sha883');
        $client->pipelines = [['id' => 6102, 'sha' => 'sha883', 'status' => 'failed']];
        $client->jobs = [['id' => 8103, 'status' => 'failed', 'artifacts' => []]];
        $negResp = $this->decodeJson(
            $controller->coverage(883, Request::create('/api/mrs/883/coverage'))->getContent(),
        );
        self::assertFalse($negResp['available']);
        self::assertNotNull($cache->find(10, 'sha883'));

        // Now artifact appears on that pipeline (or retried job) and ?refresh=1 bypasses negative cache!
        $client->jobs = [[
            'id' => 8104,
            'status' => 'success',
            'artifacts' => [['file_type' => 'cobertura', 'filename' => 'coverage/cobertura.xml']],
        ]];
        $refreshedResp = $this->decodeJson(
            $controller->coverage(883, Request::create('/api/mrs/883/coverage?refresh=1'))->getContent(),
        );
        self::assertTrue($refreshedResp['available']);
        self::assertSame(2, $client->rawGetCalls);
    }

    public function testJiraBrowseUrlNormalizationAcrossRuntimeConfigAndApiBuilder(): void
    {
        self::assertSame(
            'https://example.atlassian.net/browse/',
            JiraTicket::normalizeBrowseBaseUrl('https://example.atlassian.net'),
        );
        self::assertSame(
            'https://example.atlassian.net/browse/',
            JiraTicket::normalizeBrowseBaseUrl('https://example.atlassian.net/browse'),
        );
        self::assertSame(
            'https://example.atlassian.net/browse/',
            JiraTicket::normalizeBrowseBaseUrl('https://example.atlassian.net/browse/'),
        );
        self::assertSame(
            'https://example.atlassian.net/browse/PROJ-123',
            JiraTicket::buildIssueUrl('https://example.atlassian.net', 'PROJ-123'),
        );
        self::assertSame(
            'https://example.atlassian.net/browse/PROJ-123',
            JiraTicket::buildIssueUrl('https://example.atlassian.net/browse', 'PROJ-123'),
        );
        self::assertSame(
            'https://example.atlassian.net/browse/PROJ-123',
            JiraTicket::buildIssueUrl('https://example.atlassian.net/browse/', 'PROJ-123'),
        );
        self::assertSame('', JiraTicket::normalizeBrowseBaseUrl('javascript:alert(1)'));

        $store = new SettingsStore($this->connection);
        $runtime = new RuntimeConfig($this->config, $store, new SecretCipher('test-secret'));
        $runtime->saveFromInput(['jira_url' => 'https://example.atlassian.net']);
        self::assertSame('https://example.atlassian.net/browse/', $runtime->jiraUrl());

        $builder = new ApiBuilder(
            new DbalDatasetRepository($this->connection),
            new MetricCalculator(),
            $this->config,
            new SyncStateStore($this->connection),
            $runtime,
        );
        $data = $builder->build('day', time());
        /** @var array{jira_url: string} $meta */
        $meta = $data['meta'];
        self::assertSame('https://example.atlassian.net/browse/', $meta['jira_url']);
    }

    public function testProjectUploadControllerProxiesRasterImagesSandboxesSvgAndValidatesInputs(): void
    {
        $this->seedMr(885, 10, 885, 'sha885');

        $validPng = "\x89PNG\r\n\x1A\n\x00\x00\x00\x0DIHDR";
        $validJpg = "\xFF\xD8\xFF\xE0\x00\x10JFIF";
        $svgPayload = '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>';

        $client = new class ($validPng, $validJpg, $svgPayload) implements GitLabClientInterface {
            public string $lastPath = '';
            public int $nextStatus = 200;
            public string $nextBody = '';

            public function __construct(
                public readonly string $png,
                public readonly string $jpg,
                public readonly string $svg,
            ) {
                $this->nextBody = $png;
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
                return [];
            }

            public function jobs(int $projectId, int $pipelineId): array
            {
                return [];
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
                $this->lastPath = $path;

                return ['status' => $this->nextStatus, 'body' => $this->nextBody, 'seconds' => 0.01];
            }
        };

        $controller = new ProjectUploadController(
            new DbalDatasetRepository($this->connection),
            $client,
            $this->createHealthService(),
        );
        $secret = '882ca8f19fd7b9d5a396cdfe8c188db7';

        // 1. Valid PNG image served inline with image/png + nosniff
        $pngResp = $controller->download(10, $secret, 'screen-1440.png');
        self::assertSame(200, $pngResp->getStatusCode());
        self::assertSame('image/png', $pngResp->headers->get('Content-Type'));
        self::assertSame('nosniff', $pngResp->headers->get('X-Content-Type-Options'));
        self::assertSame('inline', $pngResp->headers->get('Content-Disposition'));
        self::assertSame($validPng, $pngResp->getContent());
        self::assertSame('projects/10/uploads/' . $secret . '/screen-1440.png', $client->lastPath);

        // 2. Valid JPEG served inline with image/jpeg
        $client->nextBody = $validJpg;
        $jpgResp = $controller->download(10, $secret, 'cards.jpg');
        self::assertSame(200, $jpgResp->getStatusCode());
        self::assertSame('image/jpeg', $jpgResp->headers->get('Content-Type'));

        // 3. SVG or spoofing SVG bytes with .png extension -> forced into sandboxed attachment download!
        $client->nextBody = $svgPayload;
        $svgResp = $controller->download(10, $secret, 'diagram.svg');
        self::assertSame(200, $svgResp->getStatusCode());
        self::assertSame('application/octet-stream', $svgResp->headers->get('Content-Type'));
        self::assertSame('sandbox', $svgResp->headers->get('Content-Security-Policy'));
        self::assertStringStartsWith('attachment;', (string) $svgResp->headers->get('Content-Disposition'));

        $spoofResp = $controller->download(10, $secret, 'fake.png');
        self::assertSame(200, $spoofResp->getStatusCode());
        self::assertSame('application/octet-stream', $spoofResp->headers->get('Content-Type'));
        self::assertSame('sandbox', $spoofResp->headers->get('Content-Security-Policy'));

        // 4. Invalid secret, path traversal, unknown project, and GitLab 404
        self::assertSame(400, $controller->download(10, 'not-hex!', 'a.png')->getStatusCode());
        self::assertSame(400, $controller->download(10, $secret, '../secret.png')->getStatusCode());
        self::assertSame(400, $controller->download(10, $secret, 'sub/a.png')->getStatusCode());
        self::assertSame(404, $controller->download(99999, $secret, 'a.png')->getStatusCode());

        $client->nextStatus = 404;
        $client->nextBody = '{"message":"404 Not found"}';
        self::assertSame(404, $controller->download(10, $secret, 'missing.png')->getStatusCode());
    }

    protected function tearDown(): void
    {
        $this->connection->close();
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

            public function fetchMergeRequest(int $projectId, int $iid, string $personalToken): array
            {
                return ['status' => 200, 'body' => '{"state":"opened"}', 'seconds' => 0.01];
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

            public function updateDiscussionNote(
                int $projectId,
                int $iid,
                string $discussionId,
                string $noteId,
                string $personalToken,
                string $body,
            ): array {
                $resp = (string) json_encode([
                    'id' => (int) $noteId,
                    'body' => $body,
                    'created_at' => '2026-12-22T10:00:00Z',
                    'updated_at' => '2026-12-22T12:00:00Z',
                    'author' => ['id' => 2, 'name' => 'Bob', 'username' => 'bob', 'avatar_url' => null],
                ]);

                return ['status' => 200, 'body' => $resp, 'seconds' => 0.01];
            }

            public function deleteDiscussionNote(
                int $projectId,
                int $iid,
                string $discussionId,
                string $noteId,
                string $personalToken,
            ): array {
                return ['status' => 204, 'body' => '', 'seconds' => 0.01];
            }
        };
    }

    /**
     * @param list<string> $args
     */
    private function runGit(ProcessGitCommandRunner $runner, string $cwd, array $args): string
    {
        $res = $runner->run($args, $cwd);
        if (!$res->isSuccess()) {
            self::fail('git failed: ' . $res->stderr);
        }

        return $res->stdout;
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
