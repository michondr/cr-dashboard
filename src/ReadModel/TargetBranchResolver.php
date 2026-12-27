<?php

declare(strict_types=1);

namespace App\ReadModel;

use function is_string;
use function trim;

/**
 * Pure helper for stacked MR detection and parent/target MR resolution.
 *
 * A merge request is considered stacked (`is_non_default_target = true`) when
 * its `target_branch` is non-empty and differs from the project's default
 * branch (or differs from both `master` and `main` when `default_branch` is not
 * yet cached on the project row).
 */
final class TargetBranchResolver
{
    public static function isNonDefaultTarget(
        null|string $targetBranch,
        null|string $projectDefaultBranch = null,
    ): bool {
        if ($targetBranch === null) {
            return false;
        }
        $cleanTarget = trim($targetBranch);
        if ($cleanTarget === '') {
            return false;
        }

        if ($projectDefaultBranch !== null && trim($projectDefaultBranch) !== '') {
            return $cleanTarget !== trim($projectDefaultBranch);
        }

        return $cleanTarget !== 'master' && $cleanTarget !== 'main';
    }

    /**
     * Finds the MR in `$allMrs` from the same project whose `source_branch`
     * matches `$targetBranch` (preferring `state = 'opened'`, falling back to
     * the most recently updated `merged` MR).
     *
     * @param list<array<string, int|float|string|null>> $allMrs
     *
     * @return null|array{
     *   id: int,
     *   iid: int,
     *   title: string,
     *   state: string,
     *   web_url: string,
     *   head_sha: null|string
     * }
     */
    public static function resolveTargetMr(
        int $mrId,
        int $projectId,
        null|string $targetBranch,
        array $allMrs,
    ): null|array {
        if ($targetBranch === null) {
            return null;
        }
        $cleanTarget = trim($targetBranch);
        if ($cleanTarget === '') {
            return null;
        }

        $bestOpened = null;
        $bestOpenedUpdated = -1;
        $bestMerged = null;
        $bestMergedUpdated = -1;

        foreach ($allMrs as $candidate) {
            $candId = (int) ($candidate['id'] ?? 0);
            if ($candId === 0 || $candId === $mrId) {
                continue;
            }
            if ((int) ($candidate['project_id'] ?? 0) !== $projectId) {
                continue;
            }
            $candSource = is_string($candidate['source_branch'] ?? null)
                ? trim($candidate['source_branch'])
                : '';
            if ($candSource !== $cleanTarget) {
                continue;
            }

            $candState = (string) ($candidate['state'] ?? '');
            $candUpdated = (int) ($candidate['updated_at'] ?? 0);
            if ($candState === 'opened') {
                if ($bestOpened === null || $candUpdated > $bestOpenedUpdated) {
                    $bestOpened = $candidate;
                    $bestOpenedUpdated = $candUpdated;
                }
            } elseif ($candState === 'merged') {
                if ($bestMerged === null || $candUpdated > $bestMergedUpdated) {
                    $bestMerged = $candidate;
                    $bestMergedUpdated = $candUpdated;
                }
            }
        }

        $chosen = $bestOpened ?? $bestMerged;
        if ($chosen === null) {
            return null;
        }

        $headSha = is_string($chosen['head_sha'] ?? null) && trim($chosen['head_sha']) !== ''
            ? trim($chosen['head_sha'])
            : null;

        return [
            'id' => (int) $chosen['id'],
            'iid' => (int) ($chosen['iid'] ?? 0),
            'title' => (string) ($chosen['title'] ?? ''),
            'state' => (string) ($chosen['state'] ?? ''),
            'web_url' => (string) ($chosen['web_url'] ?? ''),
            'head_sha' => $headSha,
        ];
    }

    /**
     * Strips internal fields (`head_sha`) for public API serialization.
     *
     * @param null|array{
     *   id: int,
     *   iid: int,
     *   title: string,
     *   state: string,
     *   web_url: string,
     *   head_sha: null|string
     * } $resolved
     *
     * @return null|array{id: int, iid: int, title: string, state: string, web_url: string}
     */
    public static function toApiTargetMr(null|array $resolved): null|array
    {
        if ($resolved === null) {
            return null;
        }

        return [
            'id' => $resolved['id'],
            'iid' => $resolved['iid'],
            'title' => $resolved['title'],
            'state' => $resolved['state'],
            'web_url' => $resolved['web_url'],
        ];
    }
}
