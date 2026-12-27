<?php

declare(strict_types=1);

namespace App\Tests\Unit;

use App\Metrics\PipelineIndicator;
use PHPUnit\Framework\TestCase;

final class PipelineIndicatorTest extends TestCase
{
    public function testNoPipelinesYieldsNone(): void
    {
        self::assertSame(
            ['status' => '', 'indicator' => 'none', 'tint' => null],
            PipelineIndicator::compute([], []),
        );
    }

    public function testSuccessYieldsCheck(): void
    {
        self::assertSame(
            ['status' => 'success', 'indicator' => 'check', 'tint' => null],
            PipelineIndicator::compute([['id' => 1, 'status' => 'success']], []),
        );
    }

    public function testExplicitWarningStatusYieldsWarning(): void
    {
        self::assertSame(
            ['status' => 'warning', 'indicator' => 'warning', 'tint' => null],
            PipelineIndicator::compute([['id' => 1, 'status' => 'warning']], []),
        );
    }

    public function testSuccessWithAllowedFailureWarningJobYieldsWarning(): void
    {
        self::assertSame(
            ['status' => 'warning', 'indicator' => 'warning', 'tint' => null],
            PipelineIndicator::compute(
                [['id' => 10, 'status' => 'success']],
                [
                    ['pipeline_id' => 10, 'status' => 'success'],
                    ['pipeline_id' => 10, 'status' => 'warning'],
                ],
            ),
        );
    }

    public function testFailedYieldsFail(): void
    {
        self::assertSame(
            ['status' => 'failed', 'indicator' => 'fail', 'tint' => null],
            PipelineIndicator::compute([['id' => 1, 'status' => 'failed']], []),
        );
    }

    public function testCanceledYieldsNeutral(): void
    {
        self::assertSame(
            ['status' => 'canceled', 'indicator' => 'neutral', 'tint' => null],
            PipelineIndicator::compute([['id' => 1, 'status' => 'canceled']], []),
        );
    }

    public function testRunningWithNoFinishedJobsIsPlainSpinner(): void
    {
        self::assertSame(
            ['status' => 'running', 'indicator' => 'spinner', 'tint' => null],
            PipelineIndicator::compute(
                [['id' => 1, 'status' => 'running']],
                [['pipeline_id' => 1, 'status' => 'running']],
            ),
        );
    }

    public function testRunningWithFailedJobTintsSpinnerRed(): void
    {
        self::assertSame(
            ['status' => 'running', 'indicator' => 'spinner', 'tint' => 'fail'],
            PipelineIndicator::compute(
                [['id' => 1, 'status' => 'running']],
                [
                    ['pipeline_id' => 1, 'status' => 'running'],
                    ['pipeline_id' => 1, 'status' => 'failed'],
                ],
            ),
        );
    }

    public function testRunningWithWarningJobTintsSpinnerOrange(): void
    {
        self::assertSame(
            ['status' => 'running', 'indicator' => 'spinner', 'tint' => 'warn'],
            PipelineIndicator::compute(
                [['id' => 1, 'status' => 'running']],
                [['pipeline_id' => 1, 'status' => 'warning']],
            ),
        );
    }

    public function testRunningFailedWinsOverWarning(): void
    {
        self::assertSame(
            ['status' => 'running', 'indicator' => 'spinner', 'tint' => 'fail'],
            PipelineIndicator::compute(
                [['id' => 1, 'status' => 'running']],
                [
                    ['pipeline_id' => 1, 'status' => 'warning'],
                    ['pipeline_id' => 1, 'status' => 'failed'],
                ],
            ),
        );
    }

    public function testLatestPipelineIsTheOneWithHighestId(): void
    {
        self::assertSame(
            ['status' => 'running', 'indicator' => 'spinner', 'tint' => 'fail'],
            PipelineIndicator::compute(
                [
                    ['id' => 10, 'status' => 'success'],
                    ['id' => 11, 'status' => 'running'],
                ],
                [['pipeline_id' => 11, 'status' => 'failed']],
            ),
        );
    }

    public function testJobsFromOlderPipelineDoNotTintTheSpinner(): void
    {
        self::assertSame(
            ['status' => 'running', 'indicator' => 'spinner', 'tint' => null],
            PipelineIndicator::compute(
                [['id' => 11, 'status' => 'running']],
                [['pipeline_id' => 10, 'status' => 'failed']],
            ),
        );
    }

    public function testLatestReturnsHighestIdPipelineOrNull(): void
    {
        self::assertNull(PipelineIndicator::latest([]));
        self::assertSame(
            ['id' => 42, 'status' => 'success', 'web_url' => 'https://gitlab.example.test/g/p/-/pipelines/42'],
            PipelineIndicator::latest([
                ['id' => 10, 'status' => 'failed', 'web_url' => null],
                ['id' => 42, 'status' => 'success', 'web_url' => 'https://gitlab.example.test/g/p/-/pipelines/42'],
                ['id' => 25, 'status' => 'canceled', 'web_url' => null],
            ]),
        );
    }

    public function testDeriveUrlPrefersStoredWebUrlThenMrWebUrlThenProjectFallback(): void
    {
        // Stored web_url wins (e.g. fork pipeline)
        self::assertSame(
            'https://gitlab.example.test/fork/app/-/pipelines/9001',
            PipelineIndicator::deriveUrl(
                'https://gitlab.example.test/fork/app/-/pipelines/9001',
                'https://gitlab.example.test/team/app/-/merge_requests/123',
                9001,
                'https://gitlab.example.test',
                'team/app',
            ),
        );

        // Existing DB rows with NULL web_url derive directly from mr.web_url (including nested subgroups)
        self::assertSame(
            'https://gitlab.example.test/org/sub/app/-/pipelines/45678',
            PipelineIndicator::deriveUrl(
                null,
                'https://gitlab.example.test/org/sub/app/-/merge_requests/789/diffs?view=inline',
                45678,
            ),
        );

        // Non-standard mr.web_url falls back to gitlabUrl + projectPath
        self::assertSame(
            'https://gitlab.example.test/group/app/-/pipelines/9101',
            PipelineIndicator::deriveUrl(
                '',
                'https://gitlab.example/mr/71',
                9101,
                'https://gitlab.example.test',
                'group/app',
            ),
        );

        // Invalid pipeline id or missing URL sources yield null
        self::assertNull(PipelineIndicator::deriveUrl(null, 'https://gitlab.example.test/g/p/-/merge_requests/1', 0));
        self::assertNull(PipelineIndicator::deriveUrl(null, '', 123, '', ''));
    }
}
