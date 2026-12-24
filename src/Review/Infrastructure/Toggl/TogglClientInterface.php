<?php

declare(strict_types=1);

namespace App\Review\Infrastructure\Toggl;

/**
 * Thin proxy client for Toggl Track API v9 using a caller-supplied API token
 * (never stored in the shared database or written to logs).
 */
interface TogglClientInterface
{
    /**
     * Creates a time entry in Toggl Track API v9.
     *
     * @param array<string, mixed> $payload
     *
     * @return array{status: int, body: string}
     */
    public function createTimeEntry(string $apiToken, int $workspaceId, array $payload): array;

    /**
     * Fetches workspaces accessible by the caller's Toggl token.
     *
     * @return array{status: int, body: string}
     */
    public function fetchWorkspaces(string $apiToken): array;

    /**
     * Fetches the caller's profile along with workspaces, projects, and tags
     * (`GET /api/v9/me?with_related_data=true`).
     *
     * @return array{status: int, body: string}
     */
    public function fetchMeWithRelatedData(string $apiToken): array;
}
