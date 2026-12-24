<?php

declare(strict_types=1);

namespace App\Review\Infrastructure\GitLab;

/**
 * Performs credential-scoped GitLab REST API probes (used by Settings connectivity
 * tests and personal PAT verification without persisting browser-local tokens).
 */
interface GitLabCredentialProbeInterface
{
    /**
     * @param array<string, int|string> $query
     *
     * @return array{status: int, body: string, seconds: float}
     */
    public function probeWithCredentials(
        string $gitlabUrl,
        string $token,
        string $path,
        array $query = [],
        int $timeoutSeconds = 5,
    ): array;
}
