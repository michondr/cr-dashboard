<?php

declare(strict_types=1);

namespace App\Config;

final readonly class AppConfig
{
    public const STALE_DAYS = 60;
    public const WINDOW_DAYS = 60;
    public const COVERAGE_WINDOW_DAYS = 30;
    public const MERGED_WINDOW_DAYS = 30;
    /** Trailing window for the mean/median and approvals-given chart points. */
    public const ROLLING_WINDOW_DAYS = 30;
    public const LOCK_TIMEOUT_SECONDS = 1800;

    public function __construct(
        public string $databasePath,
        public string $gitlabUrl,
        public string $gitlabGroup,
        public string $gitlabToken,
        public float $gitlabRps,
        /** @var list<string> */
        public array $gitlabProjects,
        public int $retentionDays,
        public int $requiredApprovals,
        public string $jiraUrl,
        public string $slackToken,
        public string $slackChannel,
        public string $appUrl,
        public string $projectRoot,
        public string $gitReposDir = '/var/lib/cr-dashboard/repos',
    ) {
    }

    public function gitReposDir(): string
    {
        return $this->gitReposDir !== '' ? $this->gitReposDir : '/var/lib/cr-dashboard/repos';
    }
}
