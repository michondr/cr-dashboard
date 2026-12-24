<?php

declare(strict_types=1);

namespace App\Review\Infrastructure\Git;

interface GitCommandRunnerInterface
{
    /**
     * Runs a git command with argument array (never via shell interpolation).
     *
     * @param list<string> $args
     * @param array<string, string> $env
     */
    public function run(
        array $args,
        null|string $cwd = null,
        array $env = [],
        int $timeoutSeconds = 60,
    ): GitCommandResult;
}
