<?php

declare(strict_types=1);

namespace App\Tests\Integration;

use App\Config\AppConfig;
use App\Config\RuntimeConfig;
use App\Config\SecretCipher;
use App\Config\SettingsStore;
use App\Controller\LeaderboardController;
use App\Controller\ReviewActionController;
use App\Metrics\LeaderboardCalculator;
use App\Metrics\MetricCalculator;
use App\ReadModel\ApiBuilder;
use App\ReadModel\DbalDatasetRepository;
use App\ReadModel\KanbanClassifier;
use App\Review\Application\Sync\Synchronizer;
use App\Review\Infrastructure\GitLab\GitLabHealthService;
use App\Review\Infrastructure\GitLab\GitLabReviewActionClientInterface;
use App\Review\Infrastructure\Persistence\DbalApprovalRepository;
use App\Review\Infrastructure\Persistence\DbalCommitRepository;
use App\Review\Infrastructure\Persistence\DbalDiscussionRepository;
use App\Review\Infrastructure\Persistence\DbalMergeRequestRepository;
use App\Review\Infrastructure\Persistence\DbalPipelineRepository;
use App\Review\Infrastructure\Persistence\DbalProjectRepository;
use App\Review\Infrastructure\Persistence\DbalUserRepository;
use App\Review\Infrastructure\Persistence\StandupClearStore;
use App\Review\Infrastructure\Persistence\UserReviewStateStore;
use App\Shared\Infrastructure\Persistence\ConnectionFactory;
use App\Shared\Infrastructure\Persistence\PortableTimestamp;
use App\Shared\Infrastructure\Persistence\SyncStateStore;
use App\Tests\Support\FakeGitLabClient;
use App\Tests\Support\FakeHub;
use App\Tests\Support\TestAppConfig;
use App\Tests\Support\TestSchema;
use Doctrine\DBAL\Connection;
use PHPUnit\Framework\TestCase;
use Symfony\Component\HttpFoundation\Request;

use function array_column;
use function gmdate;
use function is_int;
use function is_string;
use function json_decode;
use function json_encode;
use function time;

use const DATE_ATOM;

final class Phase3ApiTest extends TestCase
{
    private const DAY = 86400;

    private AppConfig $config;
    private Connection $connection;
    private FakeHub $hub;
    private UserReviewStateStore $reviewStates;
    private StandupClearStore $standupClears;
    private ApiBuilder $apiBuilder;

    protected function setUp(): void
    {
        $this->config = TestAppConfig::create();
        TestSchema::migrate($this->config);
        $this->connection = (new ConnectionFactory($this->config))->create();
        $this->hub = new FakeHub();
        $this->reviewStates = new UserReviewStateStore($this->connection);
        $this->standupClears = new StandupClearStore($this->connection);

        $datasetRepo = new DbalDatasetRepository($this->connection);
        $this->apiBuilder = new ApiBuilder(
            $datasetRepo,
            new MetricCalculator(),
            $this->config,
            new SyncStateStore($this->connection),
            null,
            $this->reviewStates,
            $this->standupClears,
            new KanbanClassifier(),
        );
    }

    public function testSyncTracksHeadShaAndDetectsReturnedAfterChangesOnNextPush(): void
    {
        $now = time();
        $fakeGitLab = new FakeGitLabClient();
        $fakeGitLab->projects = [
            ['id' => 1, 'path_with_namespace' => 'group/app', 'name' => 'App', 'avatar_url' => null],
        ];
        $mrPayload = [
            'id' => 501,
            'iid' => 51,
            'project_id' => 1,
            'title' => 'REC-501 - Refactor auth',
            'description' => 'desc',
            'author' => ['id' => 1, 'name' => 'Alice', 'username' => 'alice', 'avatar_url' => null],
            'state' => 'opened',
            'draft' => false,
            'created_at' => gmdate(DATE_ATOM, $now - (2 * self::DAY)),
            'updated_at' => gmdate(DATE_ATOM, $now - 3600),
            'web_url' => 'https://gitlab.example/group/app/-/merge_requests/51',
            'diff_refs' => ['head_sha' => 'sha_initial'],
            'reviewers' => [
                ['id' => 2, 'name' => 'Bob', 'username' => 'bob', 'avatar_url' => null, 'state' => 'requested_changes'],
            ],
        ];
        $fakeGitLab->mergeRequests['opened'] = [$mrPayload];
        $fakeGitLab->mergeRequests['merged'] = [];
        $fakeGitLab->commitsByIid[51] = [
            ['id' => 'sha_initial', 'title' => 'Initial commit', 'committed_date' => gmdate(DATE_ATOM, $now - 7200)],
        ];

        $sync = $this->createSynchronizer($fakeGitLab);
        $sync->full($now - 1800);

        // Before author pushes a new commit: Bob sees MR 501 in Rejected
        $kanbanBefore = $this->apiBuilder->buildKanban(2, $now - 1700);
        self::assertCount(1, $kanbanBefore['rejected']);
        self::assertSame(501, $kanbanBefore['rejected'][0]['id']);
        self::assertCount(0, $kanbanBefore['needs_review']);

        // Author pushes a new commit (head_sha changes to sha_after_fix)
        $mrPayload['diff_refs'] = ['head_sha' => 'sha_after_fix'];
        $mrPayload['updated_at'] = gmdate(DATE_ATOM, $now - 60);
        $fakeGitLab->mergeRequests['opened'] = [$mrPayload];
        $fakeGitLab->commitsByIid[51] = [
            ['id' => 'sha_initial', 'title' => 'Initial commit', 'committed_date' => gmdate(DATE_ATOM, $now - 7200)],
            ['id' => 'sha_after_fix', 'title' => 'Address feedback', 'committed_date' => gmdate(DATE_ATOM, $now - 60)],
        ];

        $sync->full($now);

        // After push: MR 501 moves to Needs my review with returned_after_changes = true!
        $kanbanAfter = $this->apiBuilder->buildKanban(2, $now);
        self::assertCount(0, $kanbanAfter['rejected']);
        self::assertCount(1, $kanbanAfter['needs_review']);
        self::assertSame(501, $kanbanAfter['needs_review'][0]['id']);
        self::assertTrue($kanbanAfter['needs_review'][0]['returned_after_changes']);
        self::assertSame('sha_after_fix', $kanbanAfter['needs_review'][0]['head_sha']);
    }

    public function testStandupClearAndReviewActionEndpointsHandlePatVpnAndPrecedence(): void
    {
        $now = time();
        $this->seedBasicUsersAndMrs($now);

        // Fake review action client with configurable responses
        $fakeActionClient = new class implements GitLabReviewActionClientInterface {
            /** @var array{status: int, body: string, seconds: float} */
            public array $verifyResponse = [
                'status' => 200,
                'body' => '{"id":2,"name":"Bob","username":"bob"}',
                'seconds' => 0.01,
            ];

            /** @var array{status: int, body: string, seconds: float} */
            public array $approveResponse = ['status' => 201, 'body' => '{}', 'seconds' => 0.01];

            /** @var array{status: int, body: string, seconds: float} */
            public array $requestChangesResponse = ['status' => 201, 'body' => '{}', 'seconds' => 0.01];

            /** @var array{status: int, body: string, seconds: float} */
            public array $fetchMrResponse = ['status' => 200, 'body' => '{"state":"opened"}', 'seconds' => 0.01];

            public function verifyPersonalUser(string $personalToken): array
            {
                return $this->verifyResponse;
            }

            public function fetchMergeRequest(int $projectId, int $iid, string $personalToken): array
            {
                return $this->fetchMrResponse;
            }

            public function approveMergeRequest(int $projectId, int $iid, string $personalToken): array
            {
                return $this->approveResponse;
            }

            public function requestChangesMergeRequest(
                int $projectId,
                int $iid,
                string $personalToken,
                string $note = '',
            ): array {
                return $this->requestChangesResponse;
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

        $controller = $this->createReviewActionController($fakeActionClient);

        // 1. Missing X-GitLab-Token returns 401 guidance (not VPN down)
        $noPatResp = $controller->approve(601, Request::create('/api/mrs/601/approve', 'POST'));
        self::assertSame(401, $noPatResp->getStatusCode());
        $noPatBody = $this->decodeResponse($noPatResp->getContent());
        self::assertTrue($noPatBody['auth_error']);
        self::assertFalse($noPatBody['vpn_down']);

        // 2. Invalid PAT (GitLab 401) returns 401 auth_error, NEVER vpn_down
        $fakeActionClient->verifyResponse = [
            'status' => 401,
            'body' => '{"message":"401 Unauthorized"}',
            'seconds' => 0.01,
        ];
        $badPatReq = Request::create('/api/mrs/601/approve', 'POST');
        $badPatReq->headers->set('X-GitLab-Token', 'glpat-bad');
        $badPatResp = $controller->approve(601, $badPatReq);
        self::assertSame(401, $badPatResp->getStatusCode());
        $badPatBody = $this->decodeResponse($badPatResp->getContent());
        self::assertTrue($badPatBody['auth_error']);
        self::assertFalse($badPatBody['vpn_down']);

        // 3. Network timeout (status 0) classifies as VPN-down (503) and publishes health event
        $fakeActionClient->verifyResponse = ['status' => 0, 'body' => 'Connection timed out', 'seconds' => 5.0];
        $vpnReq = Request::create('/api/mrs/601/approve', 'POST');
        $vpnReq->headers->set('X-GitLab-Token', 'glpat-valid');
        $vpnResp = $controller->approve(601, $vpnReq);
        self::assertSame(503, $vpnResp->getStatusCode());
        $vpnBody = $this->decodeResponse($vpnResp->getContent());
        self::assertTrue($vpnBody['vpn_down']);
        self::assertNotEmpty($this->hub->published);

        // 4. Successful Approve on MR 601 (with open discussion from Bob) -> Approved (Standup)!
        $fakeActionClient->verifyResponse = [
            'status' => 200,
            'body' => '{"id":2,"name":"Bob","username":"bob"}',
            'seconds' => 0.01,
        ];
        $okReq = Request::create('/api/mrs/601/approve', 'POST');
        $okReq->headers->set('X-GitLab-Token', 'glpat-secret-never-stored');
        $okResp = $controller->approve(601, $okReq);
        self::assertSame(200, $okResp->getStatusCode());
        $okBody = $this->decodeResponse($okResp->getContent());
        self::assertTrue($okBody['ok']);
        self::assertIsArray($okBody['kanban']);
        $approvedStandup = $okBody['kanban']['approved_standup'];
        self::assertIsArray($approvedStandup);
        $approvedIds = [];
        foreach ($approvedStandup as $item) {
            self::assertIsArray($item);
            $approvedIds[] = $item['id'];
        }
        // MR 601 (open, approved with open discussion) is in Approved; MR 602 (merged) is in Merged!
        self::assertContains(601, $approvedIds);
        self::assertNotContains(602, $approvedIds);

        $mergedList = $okBody['kanban']['merged'];
        self::assertIsArray($mergedList);
        $mergedById = [];
        foreach ($mergedList as $item) {
            self::assertIsArray($item);
            $idKey = is_int($item['id'] ?? null) ? $item['id'] : 0;
            $mergedById[$idKey] = $item;
        }
        self::assertArrayHasKey(602, $mergedById);
        self::assertTrue($mergedById[602]['approved_by_me']);
        self::assertArrayHasKey(606, $mergedById);
        self::assertFalse($mergedById[606]['approved_by_me']);
        // Merged column is ordered newest-merged first (606 merged at -600 before 602 merged at -1800)
        self::assertSame([606, 602], array_column($mergedList, 'id'));

        // Ensure personal PAT was NEVER stored in app_settings
        $storedSettings = $this->connection->fetchAllAssociative('SELECT setting_value FROM app_settings');
        foreach ($storedSettings as $row) {
            $val = is_string($row['setting_value'] ?? null) ? $row['setting_value'] : '';
            self::assertStringNotContainsString('glpat-secret-never-stored', $val);
        }

        // 5. Request changes on MR 603 -> moves to Rejected
        $rcBodyJson = (string) json_encode(['note' => 'Please add tests']);
        $rcReq = Request::create('/api/mrs/603/request-changes', 'POST', [], [], [], [], $rcBodyJson);
        $rcReq->headers->set('X-GitLab-Token', 'glpat-secret-never-stored');
        $rcResp = $controller->requestChanges(603, $rcReq);
        self::assertSame(200, $rcResp->getStatusCode());
        $rcBody = $this->decodeResponse($rcResp->getContent());
        self::assertTrue($rcBody['ok']);
        self::assertIsArray($rcBody['kanban']);
        $rejectedList = $rcBody['kanban']['rejected'];
        self::assertIsArray($rejectedList);
        self::assertCount(1, $rejectedList);
        self::assertIsArray($rejectedList[0]);
        self::assertSame(603, $rejectedList[0]['id']);

        // 6. POST /api/standup/clear empties ONLY Approved (open MR 601), leaving Merged (606, 602) intact!
        $clearJson = (string) json_encode(['user_id' => 2]);
        $clearReq = Request::create('/api/standup/clear', 'POST', [], [], [], [], $clearJson);
        $clearResp = $controller->clearStandup($clearReq);
        self::assertSame(200, $clearResp->getStatusCode());
        $clearBody = $this->decodeResponse($clearResp->getContent());
        self::assertTrue($clearBody['ok']);
        self::assertSame(1, $clearBody['cleared_count']);
        self::assertIsArray($clearBody['kanban']);
        $standupAfterClear = $clearBody['kanban']['approved_standup'];
        self::assertIsArray($standupAfterClear);
        self::assertCount(0, $standupAfterClear);
        $mergedAfterApprovedClear = $clearBody['kanban']['merged'];
        self::assertIsArray($mergedAfterApprovedClear);
        self::assertSame([606, 602], array_column($mergedAfterApprovedClear, 'id'));

        // 6b. POST /api/standup/clear-merged empties Merged (606, 602) independently!
        $clearMergedReq = Request::create('/api/standup/clear-merged', 'POST', [], [], [], [], $clearJson);
        $clearMergedResp = $controller->clearMerged($clearMergedReq);
        self::assertSame(200, $clearMergedResp->getStatusCode());
        $clearMergedBody = $this->decodeResponse($clearMergedResp->getContent());
        self::assertTrue($clearMergedBody['ok']);
        self::assertSame('merged', $clearMergedBody['column']);
        self::assertSame(2, $clearMergedBody['cleared_count']);
        self::assertIsArray($clearMergedBody['kanban']);
        $mergedAfterClear = $clearMergedBody['kanban']['merged'];
        self::assertIsArray($mergedAfterClear);
        self::assertCount(0, $mergedAfterClear);
        self::assertNotNull($clearMergedBody['kanban']['merged_cleared_at']);

        // 7. GET /api/leaderboard returns 7 directional + 3 neutral metrics in median mode
        $lbController = new LeaderboardController(
            new DbalDatasetRepository($this->connection),
            new LeaderboardCalculator(),
        );
        $lbResp = $lbController->index(Request::create('/api/leaderboard?mode=median', 'GET'));
        self::assertSame(200, $lbResp->getStatusCode());
        $lbBody = $this->decodeResponse($lbResp->getContent());
        self::assertSame('median', $lbBody['mode']);
        $directional = $lbBody['directional'];
        $neutral = $lbBody['neutral'];
        self::assertIsArray($directional);
        self::assertIsArray($neutral);
        self::assertCount(7, $directional);
        self::assertCount(3, $neutral);
    }

    public function testStaleMrsExcludedFromKanbanNeedsReviewAndMyViewByDefaultWithIncludeStaleToggle(): void
    {
        $now = time();
        $this->seedBasicUsersAndMrs($now);

        // MR 604: stale (65 days old), untouched by Bob -> must NOT appear in Needs my review by default
        $this->connection->executeStatement(
            'INSERT INTO merge_requests (
                id, iid, project_id, title, description, author_id, state, draft,
                created_at, merged_at, closed_at, updated_at, web_url, head_sha
            ) VALUES (604, 64, 1, ?, ?, 1, ?, FALSE, ?, NULL, NULL, ?, ?, ?)',
            [
                'REC-604 - Stale untouched MR',
                'desc',
                'opened',
                PortableTimestamp::toStorage($now - (65 * self::DAY)),
                PortableTimestamp::toStorage($now - 3600),
                'https://gitlab.example/mr/64',
                'sha_604',
            ],
        );

        // MR 605: stale (70 days old), already approved by Bob -> MUST stay in Approved (Standup)
        $this->connection->executeStatement(
            'INSERT INTO merge_requests (
                id, iid, project_id, title, description, author_id, state, draft,
                created_at, merged_at, closed_at, updated_at, web_url, head_sha
            ) VALUES (605, 65, 1, ?, ?, 1, ?, FALSE, ?, NULL, NULL, ?, ?, ?)',
            [
                'REC-605 - Stale approved MR',
                'desc',
                'opened',
                PortableTimestamp::toStorage($now - (70 * self::DAY)),
                PortableTimestamp::toStorage($now - 3600),
                'https://gitlab.example/mr/65',
                'sha_605',
            ],
        );
        $this->connection->executeStatement(
            'INSERT INTO approvals (merge_request_id, user_id, created_at) VALUES (605, 2, ?)',
            [PortableTimestamp::toStorage($now - 1800)],
        );

        // Default buildKanban ($includeStale = false): MR 604 excluded, MR 605 retained in Approved (Standup)
        $kanbanDefault = $this->apiBuilder->buildKanban(2, $now);
        self::assertSame([603], array_column($kanbanDefault['needs_review'], 'id'));
        self::assertSame(1, $kanbanDefault['stale_needs_review_count']);
        self::assertContains(605, array_column($kanbanDefault['approved_standup'], 'id'));

        // Opt-in buildKanban ($includeStale = true): MR 604 included in Needs my review
        $kanbanWithStale = $this->apiBuilder->buildKanban(2, $now, [], true);
        self::assertContains(603, array_column($kanbanWithStale['needs_review'], 'id'));
        self::assertContains(604, array_column($kanbanWithStale['needs_review'], 'id'));
        self::assertSame(1, $kanbanWithStale['stale_needs_review_count']);

        // Table /api/data?user=2 also excludes stale MR 604 by default and includes it with include_stale=1
        $dataDefault = $this->apiBuilder->build('day', $now, 2);
        /** @var list<array{id: int}> $defaultMrs */
        $defaultMrs = $dataDefault['mrs'];
        self::assertNotContains(604, array_column($defaultMrs, 'id'));
        self::assertNull($this->apiBuilder->buildMr(604, $now, 2, [], false));
        self::assertNotNull($this->apiBuilder->buildMr(604, $now, 2, [], true));
    }

    public function testSynchronizerDetectsPipelineWarningFromDetailedStatusAndAllowFailureJob(): void
    {
        $now = time();
        $client = new FakeGitLabClient();
        $client->projects = [
            ['id' => 1, 'path_with_namespace' => 'group/app', 'name' => 'App'],
        ];
        $client->mergeRequests['opened'] = [
            [
                'id' => 701,
                'iid' => 71,
                'project_id' => 1,
                'title' => 'MR with allow_failure warning job',
                'description' => 'desc',
                'author' => ['id' => 1, 'name' => 'Alice', 'username' => 'alice'],
                'state' => 'opened',
                'draft' => false,
                'created_at' => gmdate('c', $now - 7200),
                'updated_at' => gmdate('c', $now - 300),
                'web_url' => 'https://gitlab.example/mr/71',
                'diff_refs' => ['head_sha' => 'sha_701'],
            ],
            [
                'id' => 702,
                'iid' => 72,
                'project_id' => 1,
                'title' => 'MR with detailed_status success-with-warnings',
                'description' => 'desc',
                'author' => ['id' => 1, 'name' => 'Alice', 'username' => 'alice'],
                'state' => 'opened',
                'draft' => false,
                'created_at' => gmdate('c', $now - 7200),
                'updated_at' => gmdate('c', $now - 300),
                'web_url' => 'https://gitlab.example/mr/72',
                'diff_refs' => ['head_sha' => 'sha_702'],
            ],
        ];
        $client->pipelinesByIid[71] = [
            ['id' => 9101, 'status' => 'success', 'created_at' => gmdate('c', $now - 600)],
        ];
        $client->jobsByPipeline[9101] = [
            ['id' => 5001, 'status' => 'success', 'allow_failure' => false],
            ['id' => 5002, 'status' => 'failed', 'allow_failure' => true],
        ];
        $client->pipelinesByIid[72] = [
            [
                'id' => 9102,
                'status' => 'success',
                'detailed_status' => ['group' => 'success-with-warnings', 'icon' => 'status_warning'],
                'created_at' => gmdate('c', $now - 600),
            ],
        ];

        $sync = $this->createSynchronizer($client);
        $sync->full($now);

        $mr701 = $this->apiBuilder->buildMr(701, $now);
        self::assertNotNull($mr701);
        self::assertSame(
            [
                'id' => 9101,
                'status' => 'warning',
                'indicator' => 'warning',
                'tint' => null,
                'url' => 'https://gitlab.example.test/group/app/-/pipelines/9101',
            ],
            $mr701['pipeline'],
        );
        self::assertSame('https://gitlab.example.test/group/app/-/pipelines/9101', $mr701['pipeline_url']);

        $mr702 = $this->apiBuilder->buildMr(702, $now);
        self::assertNotNull($mr702);
        self::assertSame(
            [
                'id' => 9102,
                'status' => 'warning',
                'indicator' => 'warning',
                'tint' => null,
                'url' => 'https://gitlab.example.test/group/app/-/pipelines/9102',
            ],
            $mr702['pipeline'],
        );
        self::assertSame('https://gitlab.example.test/group/app/-/pipelines/9102', $mr702['pipeline_url']);
    }

    public function testPipelineUrlExposedAcrossDataMrAndKanbanForStoredAndLegacyNullRows(): void
    {
        $now = time();
        $client = new FakeGitLabClient();
        $client->projects = [
            ['id' => 1, 'path_with_namespace' => 'team/service', 'name' => 'Service'],
        ];
        $client->mergeRequests['opened'] = [
            [
                'id' => 801,
                'iid' => 81,
                'project_id' => 1,
                'title' => 'MR with stored pipeline web_url',
                'description' => 'desc',
                'author' => ['id' => 1, 'name' => 'Alice', 'username' => 'alice'],
                'state' => 'opened',
                'draft' => false,
                'created_at' => gmdate('c', $now - 7200),
                'updated_at' => gmdate('c', $now - 300),
                'web_url' => 'https://gitlab.custom.test/team/service/-/merge_requests/81',
                'diff_refs' => ['head_sha' => 'sha_801'],
            ],
            [
                'id' => 802,
                'iid' => 82,
                'project_id' => 1,
                'title' => 'MR with legacy NULL pipeline web_url',
                'description' => 'desc',
                'author' => ['id' => 1, 'name' => 'Alice', 'username' => 'alice'],
                'state' => 'opened',
                'draft' => false,
                'created_at' => gmdate('c', $now - 7200),
                'updated_at' => gmdate('c', $now - 300),
                'web_url' => 'https://gitlab.custom.test/team/service/-/merge_requests/82',
                'diff_refs' => ['head_sha' => 'sha_802'],
            ],
            [
                'id' => 803,
                'iid' => 83,
                'project_id' => 1,
                'title' => 'MR without any pipeline',
                'description' => 'desc',
                'author' => ['id' => 1, 'name' => 'Alice', 'username' => 'alice'],
                'state' => 'opened',
                'draft' => false,
                'created_at' => gmdate('c', $now - 7200),
                'updated_at' => gmdate('c', $now - 300),
                'web_url' => 'https://gitlab.custom.test/team/service/-/merge_requests/83',
                'diff_refs' => ['head_sha' => 'sha_803'],
            ],
        ];
        $client->pipelinesByIid[81] = [
            [
                'id' => 9201,
                'status' => 'success',
                'web_url' => 'https://gitlab.custom.test/fork/service/-/pipelines/9201',
                'created_at' => gmdate('c', $now - 600),
            ],
        ];
        $client->pipelinesByIid[82] = [
            [
                'id' => 9202,
                'status' => 'running',
                'created_at' => gmdate('c', $now - 600),
            ],
        ];

        $sync = $this->createSynchronizer($client);
        $sync->full($now);

        // Simulate pre-existing live DB row with NULL web_url
        $this->connection->executeStatement('UPDATE pipelines SET web_url = NULL WHERE id = 9202');

        // 1. /api/mr/{id}
        $mr801 = $this->apiBuilder->buildMr(801, $now);
        $mr802 = $this->apiBuilder->buildMr(802, $now);
        $mr803 = $this->apiBuilder->buildMr(803, $now);
        self::assertNotNull($mr801);
        self::assertNotNull($mr802);
        self::assertNotNull($mr803);
        self::assertSame('https://gitlab.custom.test/fork/service/-/pipelines/9201', $mr801['pipeline_url']);
        /** @var array{id: int|null, status: string, indicator: string, tint: string|null, url: string|null} $p801 */
        $p801 = $mr801['pipeline'];
        self::assertSame('https://gitlab.custom.test/fork/service/-/pipelines/9201', $p801['url']);

        self::assertSame('https://gitlab.custom.test/team/service/-/pipelines/9202', $mr802['pipeline_url']);
        /** @var array{id: int|null, status: string, indicator: string, tint: string|null, url: string|null} $p802 */
        $p802 = $mr802['pipeline'];
        self::assertSame('https://gitlab.custom.test/team/service/-/pipelines/9202', $p802['url']);

        self::assertNull($mr803['pipeline_url']);
        /** @var array{id: int|null, status: string, indicator: string, tint: string|null, url: string|null} $p803 */
        $p803 = $mr803['pipeline'];
        self::assertNull($p803['url']);
        self::assertNull($p803['id']);

        // 2. /api/data and /api/kanban
        $data = $this->apiBuilder->build('day', $now, 2);
        /** @var list<array<string, mixed>> $mrs */
        $mrs = $data['mrs'];
        $byId = [];
        foreach ($mrs as $row) {
            $idValue = $row['id'] ?? 0;
            $byId[is_int($idValue) ? $idValue : 0] = $row;
        }
        self::assertSame('https://gitlab.custom.test/fork/service/-/pipelines/9201', $byId[801]['pipeline_url']);
        self::assertSame('https://gitlab.custom.test/team/service/-/pipelines/9202', $byId[802]['pipeline_url']);
        self::assertNull($byId[803]['pipeline_url']);

        $kanban = $this->apiBuilder->buildKanban(2, $now);
        $kanbanById = [];
        foreach ($kanban['needs_review'] as $row) {
            $idValue = $row['id'] ?? 0;
            $kanbanById[is_int($idValue) ? $idValue : 0] = $row;
        }
        self::assertSame('https://gitlab.custom.test/fork/service/-/pipelines/9201', $kanbanById[801]['pipeline_url']);
        self::assertSame('https://gitlab.custom.test/team/service/-/pipelines/9202', $kanbanById[802]['pipeline_url']);
        self::assertNull($kanbanById[803]['pipeline_url']);
    }

    public function testApprove401DisambiguatesAlreadyMergedClosedSelfApprovalAndInvalidPat(): void
    {
        $now = time();
        $this->seedBasicUsersAndMrs($now);

        $actionClient = new class implements GitLabReviewActionClientInterface {
            /** @var array{status: int, body: string, seconds: float} */
            public array $verifyResponse = [
                'status' => 200,
                'body' => '{"id":2,"name":"Bob","username":"bob","avatar_url":null}',
                'seconds' => 0.01,
            ];

            /** @var array{status: int, body: string, seconds: float} */
            public array $approveResponse = [
                'status' => 401,
                'body' => '{"message":"401 Unauthorized"}',
                'seconds' => 0.01,
            ];

            /** @var array{status: int, body: string, seconds: float} */
            public array $fetchMrResponse = [
                'status' => 200,
                'body' => '{"id":601,"iid":61,"state":"merged","merged_at":"2026-12-29T17:48:52Z","author":{"id":1}}',
                'seconds' => 0.01,
            ];

            public function verifyPersonalUser(string $personalToken): array
            {
                return $this->verifyResponse;
            }

            public function fetchMergeRequest(int $projectId, int $iid, string $personalToken): array
            {
                return $this->fetchMrResponse;
            }

            public function approveMergeRequest(int $projectId, int $iid, string $personalToken): array
            {
                return $this->approveResponse;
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

        $controller = $this->createReviewActionController($actionClient);

        // 1. GitLab 401 on /approve + live MR is merged -> HTTP 409, DB updated to merged, Mercure changed emitted!
        $this->hub->published = [];
        $mergedReq = Request::create('/api/mrs/601/approve', 'POST', [], [], [], ['HTTP_X_GITLAB_TOKEN' => 'glpat-ok']);
        $mergedResp = $controller->approve(601, $mergedReq);
        self::assertSame(409, $mergedResp->getStatusCode());
        $mergedBody = $this->decodeResponse($mergedResp->getContent());
        self::assertFalse($mergedBody['ok']);
        self::assertFalse($mergedBody['auth_error']);
        self::assertSame('mr_already_merged', $mergedBody['error_code']);
        self::assertSame('merged', $mergedBody['mr_state']);
        self::assertIsString($mergedBody['error']);
        self::assertStringContainsString('already merged on GitLab', $mergedBody['error']);

        $dbStateAfterMerge = $this->connection->fetchOne('SELECT state FROM merge_requests WHERE id = 601');
        self::assertSame('merged', $dbStateAfterMerge);
        self::assertNotEmpty($this->hub->published);

        // 2. GitLab 401 on /approve + live MR is closed -> HTTP 409, DB updated to closed!
        $actionClient->fetchMrResponse = [
            'status' => 200,
            'body' => '{"id":603,"iid":63,"state":"closed","closed_at":"2026-12-29T17:50:00Z","author":{"id":1}}',
            'seconds' => 0.01,
        ];
        $closedReq = Request::create('/api/mrs/603/approve', 'POST', [], [], [], ['HTTP_X_GITLAB_TOKEN' => 'glpat-ok']);
        $closedResp = $controller->approve(603, $closedReq);
        self::assertSame(409, $closedResp->getStatusCode());
        $closedBody = $this->decodeResponse($closedResp->getContent());
        self::assertFalse($closedBody['auth_error']);
        self::assertSame('mr_already_closed', $closedBody['error_code']);
        self::assertSame('closed', $closedBody['mr_state']);
        self::assertSame('closed', $this->connection->fetchOne('SELECT state FROM merge_requests WHERE id = 603'));

        // 3. GitLab 401 on /approve + live MR is open & authored by PAT owner -> 409 self_approval_forbidden
        $this->connection->executeStatement("UPDATE merge_requests SET state = 'opened' WHERE id = 603");
        $actionClient->fetchMrResponse = [
            'status' => 200,
            'body' => '{"id":603,"iid":63,"state":"opened","author":{"id":2}}',
            'seconds' => 0.01,
        ];
        $selfResp = $controller->approve(603, $closedReq);
        self::assertSame(409, $selfResp->getStatusCode());
        $selfBody = $this->decodeResponse($selfResp->getContent());
        self::assertFalse($selfBody['auth_error']);
        self::assertSame('self_approval_forbidden', $selfBody['error_code']);

        // 4. Truly invalid PAT (GET /user returns 401) -> HTTP 401 with auth_error=true
        $actionClient->verifyResponse = [
            'status' => 401,
            'body' => '{"message":"401 Unauthorized"}',
            'seconds' => 0.01,
        ];
        $badPatResp = $controller->approve(603, $closedReq);
        self::assertSame(401, $badPatResp->getStatusCode());
        $badPatBody = $this->decodeResponse($badPatResp->getContent());
        self::assertTrue($badPatBody['auth_error']);
    }

    public function testBuildMrByIidResolvesOpenAndMergedMrsAndDisambiguatesByProject(): void
    {
        $now = time();
        $this->seedBasicUsersAndMrs($now);

        // Add second project sharing iid=61 to verify optional project_id disambiguation
        $this->connection->executeStatement(
            'INSERT INTO projects (id, path_with_namespace, name, avatar_url) VALUES (2, ?, ?, NULL)',
            ['group/other', 'Other'],
        );
        $this->connection->executeStatement(
            'INSERT INTO merge_requests (
                id, iid, project_id, title, description, author_id, state, draft,
                created_at, merged_at, closed_at, updated_at, web_url, head_sha
            ) VALUES (701, 61, 2, ?, ?, 1, ?, FALSE, ?, NULL, NULL, ?, ?, ?)',
            [
                'REC-701 - Other project MR !61',
                'desc',
                'opened',
                PortableTimestamp::toStorage($now - self::DAY),
                PortableTimestamp::toStorage($now - 600),
                'https://gitlab.example/other/mr/61',
                'sha_701',
            ],
        );

        // Lookup merged MR by iid (62 -> MR 602) works even though it is merged
        $mergedByIid = $this->apiBuilder->buildMrByIid(62, $now, null, 2);
        self::assertNotNull($mergedByIid);
        self::assertSame(602, $mergedByIid['id']);
        self::assertSame(62, $mergedByIid['iid']);
        self::assertSame('merged', $mergedByIid['state']);
        self::assertTrue($mergedByIid['approved_by_me']);

        // Project disambiguation picks exact project when iid collides
        $proj1 = $this->apiBuilder->buildMrByIid(61, $now, 1, 2);
        $proj2 = $this->apiBuilder->buildMrByIid(61, $now, 2, 2);
        self::assertNotNull($proj1);
        self::assertNotNull($proj2);
        self::assertSame(601, $proj1['id']);
        self::assertSame(701, $proj2['id']);

        // Missing iid returns null
        self::assertNull($this->apiBuilder->buildMrByIid(999999, $now));
    }

    protected function tearDown(): void
    {
        $this->connection->close();
    }

    private function seedBasicUsersAndMrs(int $now): void
    {
        $this->connection->executeStatement(
            'INSERT INTO users (id, name, username, avatar_url, mr_count) VALUES (1, ?, ?, NULL, 5)',
            ['Alice', 'alice'],
        );
        $this->connection->executeStatement(
            'INSERT INTO users (id, name, username, avatar_url, mr_count) VALUES (2, ?, ?, NULL, 8)',
            ['Bob', 'bob'],
        );
        $this->connection->executeStatement(
            'INSERT INTO projects (id, path_with_namespace, name, avatar_url) VALUES (1, ?, ?, NULL)',
            ['group/app', 'App'],
        );

        // MR 601: open, authored by Alice, has unresolved discussion from Bob
        $this->connection->executeStatement(
            'INSERT INTO merge_requests (
                id, iid, project_id, title, description, author_id, state, draft,
                created_at, merged_at, closed_at, updated_at, web_url, head_sha
            ) VALUES (601, 61, 1, ?, ?, 1, ?, FALSE, ?, NULL, NULL, ?, ?, ?)',
            [
                'REC-601 - Open with discussion',
                'desc',
                'opened',
                PortableTimestamp::toStorage($now - (2 * self::DAY)),
                PortableTimestamp::toStorage($now - 3600),
                'https://gitlab.example/mr/61',
                'sha_601',
            ],
        );
        $this->connection->executeStatement(
            'INSERT INTO discussions (merge_request_id, user_id, created_at, resolved) VALUES (601, 2, ?, FALSE)',
            [PortableTimestamp::toStorage($now - 3600)],
        );

        // MR 602: already merged, approved earlier by Bob (Standup retention!)
        $this->connection->executeStatement(
            'INSERT INTO merge_requests (
                id, iid, project_id, title, description, author_id, state, draft,
                created_at, merged_at, closed_at, updated_at, web_url, head_sha
            ) VALUES (602, 62, 1, ?, ?, 1, ?, FALSE, ?, ?, NULL, ?, ?, ?)',
            [
                'REC-602 - Already merged standup MR',
                'desc',
                'merged',
                PortableTimestamp::toStorage($now - (3 * self::DAY)),
                PortableTimestamp::toStorage($now - 1800),
                PortableTimestamp::toStorage($now - 1800),
                'https://gitlab.example/mr/62',
                'sha_602',
            ],
        );
        $this->connection->executeStatement(
            'INSERT INTO approvals (merge_request_id, user_id, created_at) VALUES (602, 2, ?)',
            [PortableTimestamp::toStorage($now - 3600)],
        );

        // MR 603: open, untouched by Bob
        $this->connection->executeStatement(
            'INSERT INTO merge_requests (
                id, iid, project_id, title, description, author_id, state, draft,
                created_at, merged_at, closed_at, updated_at, web_url, head_sha
            ) VALUES (603, 63, 1, ?, ?, 1, ?, FALSE, ?, NULL, NULL, ?, ?, ?)',
            [
                'REC-603 - Needs review',
                'desc',
                'opened',
                PortableTimestamp::toStorage($now - self::DAY),
                PortableTimestamp::toStorage($now - 3600),
                'https://gitlab.example/mr/63',
                'sha_603',
            ],
        );

        // MR 606: recently merged, NOT approved by Bob (appears in Merged column without approved_by_me)
        $this->connection->executeStatement(
            'INSERT INTO merge_requests (
                id, iid, project_id, title, description, author_id, state, draft,
                created_at, merged_at, closed_at, updated_at, web_url, head_sha
            ) VALUES (606, 66, 1, ?, ?, 1, ?, FALSE, ?, ?, NULL, ?, ?, ?)',
            [
                'REC-606 - Merged without Bob approval',
                'desc',
                'merged',
                PortableTimestamp::toStorage($now - (2 * self::DAY)),
                PortableTimestamp::toStorage($now - 600),
                PortableTimestamp::toStorage($now - 600),
                'https://gitlab.example/mr/66',
                'sha_606',
            ],
        );
    }

    private function createSynchronizer(FakeGitLabClient $client): Synchronizer
    {
        return new Synchronizer(
            $client,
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
            null,
            $this->reviewStates,
        );
    }

    private function createReviewActionController(
        GitLabReviewActionClientInterface $actionClient,
    ): ReviewActionController {
        $settingsStore = new SettingsStore($this->connection);
        $runtimeConfig = new RuntimeConfig($this->config, $settingsStore, new SecretCipher('test-secret'));
        $healthService = new GitLabHealthService(new FakeGitLabClient(), $runtimeConfig, $settingsStore, $this->hub);

        return new ReviewActionController(
            $this->apiBuilder,
            new DbalMergeRequestRepository($this->connection),
            new DbalUserRepository($this->connection),
            new DbalDatasetRepository($this->connection),
            new KanbanClassifier(),
            $this->reviewStates,
            $this->standupClears,
            $actionClient,
            $healthService,
            $this->connection,
            $this->hub,
        );
    }

    /**
     * @return array<string, mixed>
     */
    private function decodeResponse(false|string $content): array
    {
        self::assertIsString($content);
        $decoded = json_decode($content, true);
        self::assertIsArray($decoded);
        /** @var array<string, mixed> $decoded */

        return $decoded;
    }
}
