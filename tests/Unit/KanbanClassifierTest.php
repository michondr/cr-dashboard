<?php

declare(strict_types=1);

namespace App\Tests\Unit;

use App\ReadModel\Dataset;
use App\ReadModel\KanbanClassifier;
use PHPUnit\Framework\TestCase;

final class KanbanClassifierTest extends TestCase
{
    private const NOW = 1_760_000_000;

    public function testApprovalTakesStrictPrecedenceOverOpenDiscussionsAndRequestChanges(): void
    {
        $mr = $this->mr(101, authorId: 1, state: 'opened', headSha: 'sha_v2');
        $dataset = new Dataset(
            users: [],
            mrs: [$mr],
            approvals: [
                ['merge_request_id' => 101, 'user_id' => 2, 'created_at' => self::NOW - 60],
            ],
            discussions: [
                ['merge_request_id' => 101, 'user_id' => 2, 'created_at' => self::NOW - 300, 'resolved' => 0],
            ],
            commits: [
                ['merge_request_id' => 101, 'sha' => 'sha_v2', 'committed_date' => self::NOW - 120, 'current' => 1],
            ],
            pipelines: [],
            jobs: [],
        );

        $reviewState = [
            'merge_request_id' => 101,
            'user_id' => 2,
            'requested_changes_at' => self::NOW - 600,
            'requested_changes_sha' => 'sha_v1',
            'discussion_at' => self::NOW - 300,
            'discussion_sha' => 'sha_v1',
            'approved_at' => self::NOW - 60,
            'updated_at' => self::NOW - 60,
        ];

        $result = (new KanbanClassifier())->classify($mr, $dataset, 2, $reviewState, null);

        self::assertSame(KanbanClassifier::BUCKET_APPROVED, $result['bucket']);
        self::assertFalse($result['returned_after_changes']);
        self::assertTrue($result['approved_by_user']);
        self::assertSame(1, $result['user_unresolved_discussions']);
    }

    public function testReturnedAfterChangesDetectedWhenHeadShaChangesAfterRequestChanges(): void
    {
        $mr = $this->mr(102, authorId: 1, state: 'opened', headSha: 'sha_new');
        $dataset = new Dataset(
            users: [],
            mrs: [$mr],
            approvals: [],
            discussions: [],
            commits: [
                ['merge_request_id' => 102, 'sha' => 'sha_old', 'committed_date' => self::NOW - 3600, 'current' => 1],
                ['merge_request_id' => 102, 'sha' => 'sha_new', 'committed_date' => self::NOW - 60, 'current' => 1],
            ],
            pipelines: [],
            jobs: [],
        );

        $reviewState = [
            'merge_request_id' => 102,
            'user_id' => 2,
            'requested_changes_at' => self::NOW - 1800,
            'requested_changes_sha' => 'sha_old',
            'discussion_at' => null,
            'discussion_sha' => null,
            'approved_at' => null,
            'updated_at' => self::NOW - 1800,
        ];

        $result = (new KanbanClassifier())->classify($mr, $dataset, 2, $reviewState, null);

        self::assertSame(KanbanClassifier::BUCKET_NEEDS_REVIEW, $result['bucket']);
        self::assertTrue($result['returned_after_changes']);
        self::assertSame(1, $result['new_commits_since_review']);
        self::assertSame('sha_new', $result['head_sha']);
    }

    public function testReturnedAfterChangesDetectedWhenNewCommitArrivesAfterUnresolvedDiscussion(): void
    {
        $mr = $this->mr(103, authorId: 1, state: 'opened', headSha: 'sha_fix2');
        $dataset = new Dataset(
            users: [],
            mrs: [$mr],
            approvals: [],
            discussions: [
                ['merge_request_id' => 103, 'user_id' => 2, 'created_at' => self::NOW - 1800, 'resolved' => 0],
            ],
            commits: [
                ['merge_request_id' => 103, 'sha' => 'sha_orig', 'committed_date' => self::NOW - 3600, 'current' => 1],
                ['merge_request_id' => 103, 'sha' => 'sha_fix1', 'committed_date' => self::NOW - 600, 'current' => 1],
                ['merge_request_id' => 103, 'sha' => 'sha_fix2', 'committed_date' => self::NOW - 120, 'current' => 1],
            ],
            pipelines: [],
            jobs: [],
        );

        $result = (new KanbanClassifier())->classify($mr, $dataset, 2, null, null);

        self::assertSame(KanbanClassifier::BUCKET_NEEDS_REVIEW, $result['bucket']);
        self::assertTrue($result['returned_after_changes']);
        self::assertSame(2, $result['new_commits_since_review']);
    }

    public function testRejectedWhenNoNewerCommitArrivedAfterRequestChangesOrUnresolvedDiscussion(): void
    {
        $mr = $this->mr(104, authorId: 1, state: 'opened', headSha: 'sha_same');
        $dataset = new Dataset(
            users: [],
            mrs: [$mr],
            approvals: [],
            discussions: [
                ['merge_request_id' => 104, 'user_id' => 2, 'created_at' => self::NOW - 600, 'resolved' => 0],
            ],
            commits: [
                ['merge_request_id' => 104, 'sha' => 'sha_same', 'committed_date' => self::NOW - 3600, 'current' => 1],
            ],
            pipelines: [],
            jobs: [],
        );

        $reviewState = [
            'merge_request_id' => 104,
            'user_id' => 2,
            'requested_changes_at' => self::NOW - 600,
            'requested_changes_sha' => 'sha_same',
            'discussion_at' => self::NOW - 600,
            'discussion_sha' => 'sha_same',
            'approved_at' => null,
            'updated_at' => self::NOW - 600,
        ];

        $result = (new KanbanClassifier())->classify($mr, $dataset, 2, $reviewState, null);

        self::assertSame(KanbanClassifier::BUCKET_REJECTED, $result['bucket']);
        self::assertFalse($result['returned_after_changes']);
        self::assertSame(0, $result['new_commits_since_review']);
    }

    public function testResolvedDiscussionFallsBackToUntouchedNeedsReview(): void
    {
        $mr = $this->mr(105, authorId: 1, state: 'opened', headSha: 'sha_1');
        $dataset = new Dataset(
            users: [],
            mrs: [$mr],
            approvals: [],
            discussions: [
                ['merge_request_id' => 105, 'user_id' => 2, 'created_at' => self::NOW - 600, 'resolved' => 1],
            ],
            commits: [
                ['merge_request_id' => 105, 'sha' => 'sha_1', 'committed_date' => self::NOW - 3600, 'current' => 1],
            ],
            pipelines: [],
            jobs: [],
        );

        $result = (new KanbanClassifier())->classify($mr, $dataset, 2, null, null);

        self::assertSame(KanbanClassifier::BUCKET_NEEDS_REVIEW, $result['bucket']);
        self::assertFalse($result['returned_after_changes']);
    }

    public function testStandupRetainsMergedApprovedMrUntilClearedAndShowsNewApprovalsAfterClear(): void
    {
        $mergedMr = $this->mr(106, authorId: 1, state: 'merged', headSha: 'sha_m');
        $dataset = new Dataset(
            users: [],
            mrs: [$mergedMr],
            approvals: [
                ['merge_request_id' => 106, 'user_id' => 2, 'created_at' => self::NOW - 1200],
            ],
            discussions: [],
            commits: [],
            pipelines: [],
            jobs: [],
        );

        $classifier = new KanbanClassifier();

        // Before clear: merged MR remains visible in Approved (Standup)
        $beforeClear = $classifier->classify($mergedMr, $dataset, 2, null, null);
        self::assertSame(KanbanClassifier::BUCKET_APPROVED, $beforeClear['bucket']);

        // After Clear approved at NOW - 600 (after approval at NOW - 1200): cleared
        $afterClear = $classifier->classify($mergedMr, $dataset, 2, null, [
            'user_id' => 2,
            'cleared_at' => self::NOW - 600,
            'cleared_mr_ids' => [106],
        ]);
        self::assertSame(KanbanClassifier::BUCKET_APPROVED_CLEARED, $afterClear['bucket']);

        // If approved AFTER cleared_at (NOW - 300 > NOW - 600): visible again!
        $datasetNewApproval = new Dataset(
            users: [],
            mrs: [$mergedMr],
            approvals: [
                ['merge_request_id' => 106, 'user_id' => 2, 'created_at' => self::NOW - 300],
            ],
            discussions: [],
            commits: [],
            pipelines: [],
            jobs: [],
        );
        $afterReapprove = $classifier->classify($mergedMr, $datasetNewApproval, 2, null, [
            'user_id' => 2,
            'cleared_at' => self::NOW - 600,
            'cleared_mr_ids' => [],
        ]);
        self::assertSame(KanbanClassifier::BUCKET_APPROVED, $afterReapprove['bucket']);
    }

    public function testAuthoredOpenMrClassifiesAsAuthored(): void
    {
        $mr = $this->mr(107, authorId: 2, state: 'opened', headSha: 'sha_a');
        $dataset = new Dataset(
            users: [],
            mrs: [$mr],
            approvals: [],
            discussions: [],
            commits: [],
            pipelines: [],
            jobs: [],
        );

        $result = (new KanbanClassifier())->classify($mr, $dataset, 2, null, null);

        self::assertSame(KanbanClassifier::BUCKET_AUTHORED, $result['bucket']);
        self::assertFalse($result['returned_after_changes']);
    }

    /**
     * @return array<string, int|float|string|null>
     */
    private function mr(int $id, int $authorId, string $state, null|string $headSha): array
    {
        return [
            'id' => $id,
            'iid' => $id,
            'project_id' => 1,
            'title' => 'MR ' . $id,
            'description' => null,
            'author_id' => $authorId,
            'state' => $state,
            'draft' => 0,
            'created_at' => self::NOW - 7200,
            'merged_at' => $state === 'merged' ? self::NOW - 300 : null,
            'closed_at' => null,
            'updated_at' => self::NOW - 60,
            'web_url' => 'https://gitlab.example/mr/' . $id,
            'merge_status' => 'can_be_merged',
            'has_conflicts' => 0,
            'labels' => '[]',
            'head_sha' => $headSha,
        ];
    }
}
