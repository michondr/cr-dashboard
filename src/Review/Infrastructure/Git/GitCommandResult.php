<?php

declare(strict_types=1);

namespace App\Review\Infrastructure\Git;

final readonly class GitCommandResult
{
    public function __construct(
        public int $exitCode,
        public string $stdout,
        public string $stderr,
    ) {
    }

    public function isSuccess(): bool
    {
        return $this->exitCode === 0;
    }
}
