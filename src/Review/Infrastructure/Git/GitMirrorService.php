<?php

declare(strict_types=1);

namespace App\Review\Infrastructure\Git;

use App\Config\AppConfig;
use App\Config\RuntimeConfig;
use InvalidArgumentException;
use RuntimeException;

use function array_merge;
use function array_pop;
use function array_slice;
use function array_unique;
use function array_values;
use function base64_encode;
use function count;
use function ctype_digit;
use function explode;
use function fclose;
use function file_exists;
use function flock;
use function fopen;
use function is_dir;
use function is_resource;
use function ltrim;
use function max;
use function min;
use function mkdir;
use function preg_match;
use function preg_replace;
use function rtrim;
use function sprintf;
use function str_contains;
use function str_replace;
use function str_starts_with;
use function substr;
use function trim;

use const LOCK_EX;
use const LOCK_UN;

/**
 * Server-side bare Git mirror manager for fast local diff extraction, exact
 * commits-behind-target calculation, and changed-file checkpoint invalidation.
 *
 * Security: never stores credentials in `.git/config` or remote URLs; passes
 * the shared GitLab sync token ephemerally via `http.extraHeader` and strips
 * any token or credential substrings from all error messages.
 */
final class GitMirrorService
{
    public function __construct(
        private readonly AppConfig $config,
        private readonly null|RuntimeConfig $runtimeConfig = null,
        private readonly GitCommandRunnerInterface $runner = new ProcessGitCommandRunner(),
    ) {
    }

    /**
     * Strips the configured secret token and any embedded HTTPS basic auth or
     * Authorization headers from a string before logging or raising errors.
     */
    public static function redactSecrets(string $text, string $secretToken = ''): string
    {
        $sanitized = $text;
        if ($secretToken !== '') {
            $sanitized = str_replace($secretToken, '[REDACTED]', $sanitized);
            $encodedBasic = base64_encode('oauth2:' . $secretToken);
            $sanitized = str_replace($encodedBasic, '[REDACTED]', $sanitized);
        }

        $sanitized = (string) preg_replace(
            '/(Authorization:\s*(?:Bearer|Basic)\s+)[^\s"\']+/i',
            '$1[REDACTED]',
            $sanitized,
        );
        $sanitized = (string) preg_replace(
            '/(PRIVATE-TOKEN:\s*)[^\s"\']+/i',
            '$1[REDACTED]',
            $sanitized,
        );
        $sanitized = (string) preg_replace(
            '/(https?:\/\/)([^:@\/\s]+):([^@\/\s]+)@/i',
            '$1$2:[REDACTED]@',
            $sanitized,
        );

        return $sanitized;
    }

    public function reposDir(): string
    {
        return rtrim($this->config->gitReposDir(), '/');
    }

    public function repoPath(int $projectId): string
    {
        return sprintf('%s/%d.git', $this->reposDir(), $projectId);
    }

    public function hasMirror(int $projectId): bool
    {
        $path = $this->repoPath($projectId);

        return is_dir($path) && file_exists($path . '/HEAD');
    }

    /**
     * Lazily clones a bare mirror for `$projectId` (or fetches updates if
     * already cloned) using the shared GitLab sync token over HTTPS.
     * Serialized per-project with an advisory `flock`.
     */
    public function ensureMirrored(
        int $projectId,
        string $projectPathWithNamespace,
        bool $fetch = true,
        null|string $fallbackToken = null,
    ): string {
        $reposDir = $this->reposDir();
        if (!is_dir($reposDir) && !@mkdir($reposDir, 0775, true) && !is_dir($reposDir)) {
            throw new RuntimeException(sprintf('Unable to create git mirror directory "%s".', $reposDir));
        }

        $repoPath = $this->repoPath($projectId);
        $lockPath = sprintf('%s/.lock-%d', $reposDir, $projectId);
        $lockHandle = @fopen($lockPath, 'c+');
        if (is_resource($lockHandle)) {
            flock($lockHandle, LOCK_EX);
        }

        try {
            $sharedToken = $this->gitlabToken();
            $personalToken = $fallbackToken !== null ? trim($fallbackToken) : '';
            $tokensToTry = $this->candidateTokens($sharedToken, $personalToken);
            $remoteUrl = $this->remoteHttpsUrl($projectPathWithNamespace);

            if (!$this->hasMirror($projectId)) {
                $this->cloneMirrorWithFallback($projectId, $repoPath, $remoteUrl, $tokensToTry);

                // Configure refspec to also fetch GitLab MR head refs
                $this->runner->run([
                    '--git-dir=' . $repoPath,
                    'config',
                    '--add',
                    'remote.origin.fetch',
                    '+refs/merge-requests/*/head:refs/merge-requests/*/head',
                ]);
            }

            if ($fetch) {
                $this->fetchMirrorWithFallback($projectId, $repoPath, $remoteUrl, $tokensToTry);
            }

            return $repoPath;
        } finally {
            if (is_resource($lockHandle)) {
                flock($lockHandle, LOCK_UN);
                fclose($lockHandle);
            }
        }
    }

    /**
     * Exact commits-behind-target count using `git rev-list --count <head>..<targetRef>`.
     * Returns null when the bare mirror is not yet cloned or either ref cannot be resolved.
     */
    public function commitsBehindTarget(
        int $projectId,
        string $headSha,
        string $targetBranch,
        null|string $fallbackBaseSha = null,
    ): null|int {
        if (!$this->hasMirror($projectId) || trim($headSha) === '' || trim($targetBranch) === '') {
            return null;
        }

        $repoPath = $this->repoPath($projectId);
        $targetRef = $this->resolveTargetRef($repoPath, $targetBranch);
        if ($targetRef === null && $fallbackBaseSha !== null && trim($fallbackBaseSha) !== '') {
            $targetRef = $this->resolveCommitRef($repoPath, trim($fallbackBaseSha));
        }
        if ($targetRef === null) {
            return null;
        }

        $result = $this->runner->run([
            '--git-dir=' . $repoPath,
            'rev-list',
            '--count',
            sprintf('%s..%s', trim($headSha), $targetRef),
        ]);
        if (!$result->isSuccess()) {
            return null;
        }

        $count = trim($result->stdout);
        if ($count === '' || !ctype_digit($count)) {
            return null;
        }

        return (int) $count;
    }

    /**
     * Returns repository-relative file paths modified between `$fromSha` and `$toSha`.
     * Used for selective checkpoint invalidation when new commits arrive on an MR.
     *
     * @return list<string>
     */
    public function changedFilesBetween(int $projectId, string $fromSha, string $toSha): array
    {
        if (!$this->hasMirror($projectId) || trim($fromSha) === '' || trim($toSha) === '') {
            return [];
        }

        $repoPath = $this->repoPath($projectId);
        $result = $this->runner->run([
            '--git-dir=' . $repoPath,
            'diff',
            '--name-only',
            sprintf('%s..%s', trim($fromSha), trim($toSha)),
        ]);
        if (!$result->isSuccess()) {
            return [];
        }

        $files = [];
        foreach (explode("\n", str_replace("\r\n", "\n", $result->stdout)) as $line) {
            $trimmed = trim($line);
            if ($trimmed !== '') {
                $files[] = $trimmed;
            }
        }

        return $files;
    }

    /**
     * Returns a map of `filePath => blobSha` for all files changed in an MR
     * relative to its target branch (used to verify checkpoint file hashes).
     *
     * @return array<string, string>
     */
    public function currentFileBlobShas(int $projectId, string $headSha, string $targetBranch): array
    {
        if (!$this->hasMirror($projectId) || trim($headSha) === '') {
            return [];
        }

        $repoPath = $this->repoPath($projectId);
        $baseSha = $this->resolveMergeBase($repoPath, $headSha, $targetBranch);
        if ($baseSha === null) {
            return [];
        }

        $raw = $this->runner->run([
            '--git-dir=' . $repoPath,
            'diff',
            '--raw',
            '--no-abbrev',
            '--find-renames',
            sprintf('%s..%s', $baseSha, trim($headSha)),
        ]);
        if (!$raw->isSuccess()) {
            return [];
        }

        $parsed = GitDiffParser::parseRawTree($raw->stdout);
        $out = [];
        foreach ($parsed as $path => $meta) {
            $out[$path] = $meta['blob_sha'];
        }

        return $out;
    }

    /**
     * Reads a bounded 1-based line slice of a file at `$refSha` directly from
     * the local bare mirror (`git show <sha>:<path>`) with zero GitLab API calls.
     *
     * @return array{
     *   lines: list<array{line: int, text: string}>,
     *   total_lines: int,
     *   from: int,
     *   to: int
     * }
     */
    public function readFileLines(
        int $projectId,
        string $refSha,
        string $filePath,
        int $fromLine,
        int $toLine,
    ): array {
        $cleanSha = trim($refSha);
        if (preg_match('/^[0-9a-f]{7,40}$/i', $cleanSha) !== 1) {
            throw new InvalidArgumentException('Invalid commit or blob SHA.');
        }

        $cleanPath = $this->sanitizeGitFilePath($filePath);
        if (!$this->hasMirror($projectId)) {
            throw new RuntimeException(sprintf('Local git mirror for project %d is not initialized.', $projectId));
        }

        $from = max(1, $fromLine);
        $requestedTo = max($from, $toLine);
        $clampedTo = min($from + 499, $requestedTo);

        $repoPath = $this->repoPath($projectId);
        $res = $this->runner->run([
            '--git-dir=' . $repoPath,
            'show',
            sprintf('%s:%s', $cleanSha, $cleanPath),
        ]);
        if (!$res->isSuccess()) {
            throw new RuntimeException(sprintf(
                'File "%s" at "%s" could not be read from local mirror.',
                $cleanPath,
                $cleanSha,
            ));
        }

        $allLines = $this->splitTextLines($res->stdout);
        $totalLines = count($allLines);
        if ($totalLines === 0 || $from > $totalLines) {
            return [
                'lines' => [],
                'total_lines' => $totalLines,
                'from' => $from,
                'to' => min($clampedTo, $totalLines),
            ];
        }

        $actualTo = min($clampedTo, $totalLines);
        $slice = [];
        for ($ln = $from; $ln <= $actualTo; $ln++) {
            $slice[] = [
                'line' => $ln,
                'text' => $allLines[$ln - 1],
            ];
        }

        return [
            'lines' => $slice,
            'total_lines' => $totalLines,
            'from' => $from,
            'to' => $actualTo,
        ];
    }

    /**
     * Extracts structured commit-by-commit or squashed diff from the local bare
     * mirror with production-before-test file ordering and optional chunked
     * block slicing (`offset` / `limit`) for progressive minimap preloading.
     *
     * @param list<string> $testPatterns
     *
     * @return array{
     *   mode: string,
     *   head_sha: string,
     *   base_sha: null|string,
     *   target_branch: string,
     *   total_blocks: int,
     *   offset: int,
     *   limit: int,
     *   has_more: bool,
     *   commits: list<array<string, mixed>>,
     *   files: list<array<string, mixed>>
     * }
     */
    public function extractDiff(
        int $projectId,
        string $headSha,
        string $targetBranch = 'master',
        string $mode = 'commits',
        int $offset = 0,
        int $limit = 0,
        array $testPatterns = GitDiffParser::DEFAULT_TEST_PATTERNS,
        null|string $fallbackBaseSha = null,
    ): array {
        if (!$this->hasMirror($projectId)) {
            throw new RuntimeException(sprintf('Local git mirror for project %d is not initialized.', $projectId));
        }

        $repoPath = $this->repoPath($projectId);
        $cleanHead = trim($headSha);
        $resolvedHead = $this->resolveCommitRef($repoPath, $cleanHead);
        if ($resolvedHead === null) {
            throw new RuntimeException(sprintf(
                'Commit "%s" is not present in local mirror for project %d.',
                $cleanHead,
                $projectId,
            ));
        }

        $baseSha = $this->resolveMergeBase($repoPath, $resolvedHead, $targetBranch, $fallbackBaseSha);
        $normalizedMode = $mode === 'squashed' ? 'squashed' : 'commits';
        $safeOffset = max(0, $offset);

        if ($normalizedMode === 'squashed') {
            return $this->extractSquashedDiff(
                $repoPath,
                $resolvedHead,
                $baseSha,
                $targetBranch,
                $safeOffset,
                $limit,
                $testPatterns,
            );
        }

        return $this->extractCommitByCommitDiff(
            $repoPath,
            $resolvedHead,
            $baseSha,
            $targetBranch,
            $safeOffset,
            $limit,
            $testPatterns,
        );
    }

    /**
     * Extracts a lightweight manifest of all commits and files (NO hunk/line
     * arrays) PLUS full parsed diff payloads for only the first
     * `$initialFilesLimit` files so large MRs open near-instantly.
     *
     * @param list<string> $testPatterns
     *
     * @return array{
     *   manifest: bool,
     *   mode: string,
     *   head_sha: string,
     *   base_sha: null|string,
     *   target_branch: string,
     *   total_blocks: int,
     *   total_files: int,
     *   commits: list<array<string, mixed>>,
     *   files: list<array<string, mixed>>,
     *   initial_files: array<string, array<string, mixed>>
     * }
     */
    public function extractDiffManifest(
        int $projectId,
        string $headSha,
        string $targetBranch = 'master',
        string $mode = 'commits',
        array $testPatterns = GitDiffParser::DEFAULT_TEST_PATTERNS,
        int $initialFilesLimit = 4,
        null|string $fallbackBaseSha = null,
    ): array {
        if (!$this->hasMirror($projectId)) {
            throw new RuntimeException(sprintf('Local git mirror for project %d is not initialized.', $projectId));
        }

        $repoPath = $this->repoPath($projectId);
        $cleanHead = trim($headSha);
        $resolvedHead = $this->resolveCommitRef($repoPath, $cleanHead);
        if ($resolvedHead === null) {
            throw new RuntimeException(sprintf(
                'Commit "%s" is not present in local mirror for project %d.',
                $cleanHead,
                $projectId,
            ));
        }

        $baseSha = $this->resolveMergeBase($repoPath, $resolvedHead, $targetBranch, $fallbackBaseSha);
        $normalizedMode = $mode === 'squashed' ? 'squashed' : 'commits';
        $safeInitial = max(0, min(12, $initialFilesLimit));

        if ($normalizedMode === 'squashed') {
            $range = $baseSha !== null ? sprintf('%s..%s', $baseSha, $resolvedHead) : $resolvedHead;
            $rawRes = $this->runner->run([
                '--git-dir=' . $repoPath,
                'diff',
                '--raw',
                '--no-abbrev',
                '--find-renames',
                $range,
            ]);
            $numRes = $this->runner->run([
                '--git-dir=' . $repoPath,
                'diff',
                '--numstat',
                '-z',
                '--find-renames',
                $range,
            ]);
            $rawMeta = $rawRes->isSuccess() ? GitDiffParser::parseRawTree($rawRes->stdout) : [];
            $numstat = $numRes->isSuccess() ? GitDiffParser::parseNumstatZ($numRes->stdout) : [];
            $manifestFiles = GitDiffParser::buildManifestFiles($rawMeta, $numstat, $testPatterns);

            $initialFiles = [];
            if ($safeInitial > 0 && $manifestFiles !== []) {
                $firstSlice = array_slice($manifestFiles, 0, $safeInitial);
                $paths = $this->collectGitPaths($firstSlice);
                $loaded = $this->runTargetedPatch($repoPath, 'squashed', $range, null, $paths, $rawMeta, $testPatterns);
                foreach ($loaded as $fileDiff) {
                    $initialFiles['squashed::' . $fileDiff['path']] = $fileDiff;
                }
            }

            $totalFiles = count($manifestFiles);

            return [
                'manifest' => true,
                'mode' => 'squashed',
                'head_sha' => $resolvedHead,
                'base_sha' => $baseSha,
                'target_branch' => $targetBranch,
                'total_blocks' => $totalFiles,
                'total_files' => $totalFiles,
                'commits' => [],
                'files' => $manifestFiles,
                'initial_files' => $initialFiles,
            ];
        }

        // Commit-by-commit manifest
        $range = $baseSha !== null ? sprintf('%s..%s', $baseSha, $resolvedHead) : $resolvedHead;
        $commitHeaders = $this->listCommitHeaders($repoPath, $range);
        $commits = [];
        $totalFiles = 0;
        $initialFiles = [];
        $remainingInitial = $safeInitial;

        foreach ($commitHeaders as $idx => $meta) {
            $sha = $meta['sha'];
            $rawRes = $this->runner->run([
                '--git-dir=' . $repoPath,
                'diff-tree',
                '--no-commit-id',
                '-r',
                '--raw',
                '--root',
                '--find-renames',
                $sha,
            ]);
            $numRes = $this->runner->run([
                '--git-dir=' . $repoPath,
                'diff-tree',
                '--no-commit-id',
                '-r',
                '--numstat',
                '-z',
                '--root',
                '--find-renames',
                $sha,
            ]);
            $rawMeta = $rawRes->isSuccess() ? GitDiffParser::parseRawTree($rawRes->stdout) : [];
            $numstat = $numRes->isSuccess() ? GitDiffParser::parseNumstatZ($numRes->stdout) : [];
            $manifestFiles = GitDiffParser::buildManifestFiles($rawMeta, $numstat, $testPatterns);

            $additions = 0;
            $deletions = 0;
            foreach ($manifestFiles as $f) {
                $additions += $f['additions'];
                $deletions += $f['deletions'];
            }
            $totalFiles += count($manifestFiles);

            $commits[] = [
                'index' => $idx,
                'sha' => $sha,
                'short_sha' => $meta['short_sha'],
                'title' => $meta['title'],
                'description' => $meta['description'],
                'body' => $meta['description'],
                'author_name' => $meta['author_name'],
                'author_email' => $meta['author_email'],
                'committed_at' => $meta['committed_at'],
                'additions' => $additions,
                'deletions' => $deletions,
                'files' => $manifestFiles,
            ];

            if ($remainingInitial > 0 && $manifestFiles !== []) {
                $firstSlice = array_slice($manifestFiles, 0, $remainingInitial);
                $paths = $this->collectGitPaths($firstSlice);
                $loaded = $this->runTargetedPatch($repoPath, 'commits', $range, $sha, $paths, $rawMeta, $testPatterns);
                foreach ($loaded as $fileDiff) {
                    $initialFiles[$sha . '::' . $fileDiff['path']] = $fileDiff;
                }
                $remainingInitial = max(0, $remainingInitial - count($firstSlice));
            }
        }

        return [
            'manifest' => true,
            'mode' => 'commits',
            'head_sha' => $resolvedHead,
            'base_sha' => $baseSha,
            'target_branch' => $targetBranch,
            'total_blocks' => $totalFiles,
            'total_files' => $totalFiles,
            'commits' => $commits,
            'files' => [],
            'initial_files' => $initialFiles,
        ];
    }

    /**
     * Extracts full diff hunks ONLY for the requested small batch of file paths
     * (for lazy on-demand & priority chunk loading).
     *
     * @param list<string> $paths
     * @param list<string> $testPatterns
     *
     * @return array{
     *   mode: string,
     *   head_sha: string,
     *   base_sha: null|string,
     *   target_branch: string,
     *   commit_sha: null|string,
     *   files: list<array<string, mixed>>
     * }
     */
    public function extractFileDiffs(
        int $projectId,
        string $headSha,
        string $targetBranch = 'master',
        string $mode = 'commits',
        null|string $commitSha = null,
        array $paths = [],
        array $testPatterns = GitDiffParser::DEFAULT_TEST_PATTERNS,
        null|string $fallbackBaseSha = null,
    ): array {
        if (!$this->hasMirror($projectId)) {
            throw new RuntimeException(sprintf('Local git mirror for project %d is not initialized.', $projectId));
        }

        $repoPath = $this->repoPath($projectId);
        $cleanHead = trim($headSha);
        $resolvedHead = $this->resolveCommitRef($repoPath, $cleanHead);
        if ($resolvedHead === null) {
            throw new RuntimeException(sprintf(
                'Commit "%s" is not present in local mirror for project %d.',
                $cleanHead,
                $projectId,
            ));
        }

        $baseSha = $this->resolveMergeBase($repoPath, $resolvedHead, $targetBranch, $fallbackBaseSha);
        $normalizedMode = $mode === 'squashed' ? 'squashed' : 'commits';
        $range = $baseSha !== null ? sprintf('%s..%s', $baseSha, $resolvedHead) : $resolvedHead;

        $cleanPaths = [];
        foreach ($paths as $p) {
            $t = trim($p);
            if ($t !== '') {
                $cleanPaths[] = $t;
            }
        }
        $cleanPaths = array_values(array_unique($cleanPaths));
        if ($cleanPaths === []) {
            return [
                'mode' => $normalizedMode,
                'head_sha' => $resolvedHead,
                'base_sha' => $baseSha,
                'target_branch' => $targetBranch,
                'commit_sha' => $normalizedMode === 'commits' ? $commitSha : null,
                'files' => [],
            ];
        }

        $targetSha = null;
        if ($normalizedMode === 'commits') {
            $targetSha = $commitSha !== null && trim($commitSha) !== '' ? trim($commitSha) : $resolvedHead;
            $rawRes = $this->runner->run(array_merge([
                '--git-dir=' . $repoPath,
                'diff-tree',
                '--no-commit-id',
                '-r',
                '--raw',
                '--root',
                '--find-renames',
                $targetSha,
                '--',
            ], $cleanPaths));
        } else {
            $rawRes = $this->runner->run(array_merge([
                '--git-dir=' . $repoPath,
                'diff',
                '--raw',
                '--no-abbrev',
                '--find-renames',
                $range,
                '--',
            ], $cleanPaths));
        }
        $rawMeta = $rawRes->isSuccess() ? GitDiffParser::parseRawTree($rawRes->stdout) : [];
        $files = $this->runTargetedPatch(
            $repoPath,
            $normalizedMode,
            $range,
            $targetSha,
            $cleanPaths,
            $rawMeta,
            $testPatterns,
        );

        return [
            'mode' => $normalizedMode,
            'head_sha' => $resolvedHead,
            'base_sha' => $baseSha,
            'target_branch' => $targetBranch,
            'commit_sha' => $targetSha,
            'files' => $files,
        ];
    }

    /**
     * @param list<array{path: string, old_path: null|string}> $manifestFiles
     *
     * @return list<string>
     */
    private function collectGitPaths(array $manifestFiles): array
    {
        $paths = [];
        foreach ($manifestFiles as $f) {
            if ($f['path'] !== '') {
                $paths[] = $f['path'];
            }
            if ($f['old_path'] !== null && $f['old_path'] !== '' && $f['old_path'] !== $f['path']) {
                $paths[] = $f['old_path'];
            }
        }

        return array_values(array_unique($paths));
    }

    /**
     * @param list<string> $paths
     * @param array<string, array{status: string, blob_sha: string, old_path: null|string}> $rawMeta
     * @param list<string> $testPatterns
     *
     * @return list<array{
     *     path: string,
     *     old_path: null|string,
     *     status: string,
     *     blob_sha: string,
     *     is_test: bool,
     *     additions: int,
     *     deletions: int,
     *     binary: bool,
     *     total_lines: null|int,
     *     hunks: list<array{
     *         header: string,
     *         old_start: int,
     *         new_start: int,
     *         lines: list<array{type: string, old_no: null|int, new_no: null|int, text: string}>,
     *     }>,
     * }>
     */
    private function runTargetedPatch(
        string $repoPath,
        string $mode,
        string $range,
        null|string $commitSha,
        array $paths,
        array $rawMeta,
        array $testPatterns,
    ): array {
        if ($paths === []) {
            return [];
        }

        if ($mode === 'commits' && $commitSha !== null) {
            $args = array_merge([
                '--git-dir=' . $repoPath,
                'show',
                '--format=',
                '--patch',
                '--find-renames',
                '--unified=3',
                $commitSha,
                '--',
            ], $paths);
        } else {
            $args = array_merge([
                '--git-dir=' . $repoPath,
                'diff',
                '--patch',
                '--find-renames',
                '--unified=3',
                $range,
                '--',
            ], $paths);
        }

        $patchRes = $this->runner->run($args);
        if (!$patchRes->isSuccess()) {
            return [];
        }

        return $this->attachTotalLines(
            $repoPath,
            GitDiffParser::parseUnifiedDiff($patchRes->stdout, $rawMeta, $testPatterns),
        );
    }

    /**
     * Attaches exact `total_lines` for non-deleted, non-binary files using their
     * blob SHA in the local bare mirror so the UI knows when hidden lines exist
     * below the last hunk.
     *
     * @param list<array{
     *     path: string,
     *     old_path: null|string,
     *     status: string,
     *     blob_sha: string,
     *     is_test: bool,
     *     additions: int,
     *     deletions: int,
     *     binary: bool,
     *     hunks: list<array{
     *         header: string,
     *         old_start: int,
     *         new_start: int,
     *         lines: list<array{type: string, old_no: null|int, new_no: null|int, text: string}>,
     *     }>,
     * }> $files
     *
     * @return list<array{
     *     path: string,
     *     old_path: null|string,
     *     status: string,
     *     blob_sha: string,
     *     is_test: bool,
     *     additions: int,
     *     deletions: int,
     *     binary: bool,
     *     total_lines: null|int,
     *     hunks: list<array{
     *         header: string,
     *         old_start: int,
     *         new_start: int,
     *         lines: list<array{type: string, old_no: null|int, new_no: null|int, text: string}>,
     *     }>,
     * }>
     */
    private function attachTotalLines(string $repoPath, array $files): array
    {
        $out = [];
        foreach ($files as $file) {
            $isDeleted = $file['status'] === 'deleted';
            $isBinary = $file['binary'];
            $blobSha = trim($file['blob_sha']);
            $totalLines = ($isDeleted || $isBinary || $blobSha === '')
                ? null
                : $this->countBlobLines($repoPath, $blobSha);
            $out[] = [
                ...$file,
                'total_lines' => $totalLines,
            ];
        }

        return $out;
    }

    private function countBlobLines(string $repoPath, string $blobSha): null|int
    {
        if (preg_match('/^[0-9a-f]{7,40}$/i', $blobSha) !== 1 || preg_match('/^0+$/', $blobSha) === 1) {
            return null;
        }
        $res = $this->runner->run([
            '--git-dir=' . $repoPath,
            'cat-file',
            'blob',
            $blobSha,
        ]);
        if (!$res->isSuccess()) {
            return null;
        }

        return count($this->splitTextLines($res->stdout));
    }

    /**
     * @return list<string>
     */
    private function splitTextLines(string $raw): array
    {
        if ($raw === '') {
            return [];
        }
        $normalized = str_replace("\r\n", "\n", $raw);
        $lines = explode("\n", $normalized);
        if ($lines !== [] && $lines[count($lines) - 1] === '') {
            array_pop($lines);
        }

        return $lines;
    }

    private function sanitizeGitFilePath(string $filePath): string
    {
        $clean = trim(str_replace('\\', '/', $filePath));
        if (
            $clean === ''
            || str_contains($clean, "\0")
            || str_starts_with($clean, '/')
            || str_starts_with($clean, '-')
        ) {
            throw new InvalidArgumentException('Invalid file path.');
        }
        foreach (explode('/', $clean) as $segment) {
            if ($segment === '..') {
                throw new InvalidArgumentException('Path traversal is not allowed.');
            }
        }

        return $clean;
    }

    /**
     * @return list<array{
     *   sha: string,
     *   short_sha: string,
     *   title: string,
     *   description: string,
     *   author_name: string,
     *   author_email: string,
     *   committed_at: string
     * }>
     */
    private function listCommitHeaders(string $repoPath, string $range): array
    {
        $logRes = $this->runner->run([
            '--git-dir=' . $repoPath,
            'log',
            '--reverse',
            '--format=%H%x1f%h%x1f%s%x1f%b%x1f%an%x1f%ae%x1f%cI%x1e',
            $range,
        ]);
        if (!$logRes->isSuccess()) {
            throw new RuntimeException(
                'Failed to list commits for diff: '
                . self::redactSecrets(trim($logRes->stderr), $this->gitlabToken()),
            );
        }

        $commitHeaders = [];
        $normalized = str_replace("\r\n", "\n", $logRes->stdout);
        foreach (explode("\x1e", $normalized) as $record) {
            $trimmedRecord = trim($record, "\n\r");
            if ($trimmedRecord === '') {
                continue;
            }
            $parts = explode("\x1f", $trimmedRecord);
            if (count($parts) < 7) {
                continue;
            }
            $sha = trim($parts[0]);
            if ($sha === '') {
                continue;
            }
            $commitHeaders[] = [
                'sha' => $sha,
                'short_sha' => trim($parts[1]),
                'title' => trim($parts[2]),
                'description' => trim($parts[3]),
                'author_name' => trim($parts[4]),
                'author_email' => trim($parts[5]),
                'committed_at' => trim($parts[6]),
            ];
        }

        return $commitHeaders;
    }

    /**
     * @param list<string> $testPatterns
     *
     * @return array{
     *   mode: string,
     *   head_sha: string,
     *   base_sha: null|string,
     *   target_branch: string,
     *   total_blocks: int,
     *   offset: int,
     *   limit: int,
     *   has_more: bool,
     *   commits: list<array<string, mixed>>,
     *   files: list<array<string, mixed>>
     * }
     */
    private function extractSquashedDiff(
        string $repoPath,
        string $headSha,
        null|string $baseSha,
        string $targetBranch,
        int $offset,
        int $limit,
        array $testPatterns,
    ): array {
        $range = $baseSha !== null ? sprintf('%s..%s', $baseSha, $headSha) : $headSha;

        $rawRes = $this->runner->run([
            '--git-dir=' . $repoPath,
            'diff',
            '--raw',
            '--no-abbrev',
            '--find-renames',
            $range,
        ]);
        $rawMeta = $rawRes->isSuccess() ? GitDiffParser::parseRawTree($rawRes->stdout) : [];

        $patchRes = $this->runner->run([
            '--git-dir=' . $repoPath,
            'diff',
            '--patch',
            '--find-renames',
            '--unified=3',
            $range,
        ]);
        if (!$patchRes->isSuccess()) {
            $errMsg = self::redactSecrets(trim($patchRes->stderr), $this->gitlabToken());
            throw new RuntimeException('Failed to extract squashed diff: ' . $errMsg);
        }

        $allFiles = $this->attachTotalLines(
            $repoPath,
            GitDiffParser::parseUnifiedDiff($patchRes->stdout, $rawMeta, $testPatterns),
        );
        $total = count($allFiles);
        $effectiveLimit = $limit > 0 ? $limit : max(1, $total);
        $sliced = $limit > 0 ? array_values(array_slice($allFiles, $offset, $effectiveLimit)) : $allFiles;
        $hasMore = ($offset + count($sliced)) < $total;

        return [
            'mode' => 'squashed',
            'head_sha' => $headSha,
            'base_sha' => $baseSha,
            'target_branch' => $targetBranch,
            'total_blocks' => $total,
            'offset' => $offset,
            'limit' => $effectiveLimit,
            'has_more' => $hasMore,
            'commits' => [],
            'files' => $sliced,
        ];
    }

    /**
     * @param list<string> $testPatterns
     *
     * @return array{
     *   mode: string,
     *   head_sha: string,
     *   base_sha: null|string,
     *   target_branch: string,
     *   total_blocks: int,
     *   offset: int,
     *   limit: int,
     *   has_more: bool,
     *   commits: list<array<string, mixed>>,
     *   files: list<array<string, mixed>>
     * }
     */
    private function extractCommitByCommitDiff(
        string $repoPath,
        string $headSha,
        null|string $baseSha,
        string $targetBranch,
        int $offset,
        int $limit,
        array $testPatterns,
    ): array {
        $range = $baseSha !== null ? sprintf('%s..%s', $baseSha, $headSha) : $headSha;
        $commitHeaders = $this->listCommitHeaders($repoPath, $range);

        $total = count($commitHeaders);
        $effectiveLimit = $limit > 0 ? $limit : max(1, $total);
        $slice = $limit > 0 ? array_values(array_slice($commitHeaders, $offset, $effectiveLimit)) : $commitHeaders;

        $commits = [];
        foreach ($slice as $idx => $meta) {
            $sha = $meta['sha'];
            $rawRes = $this->runner->run([
                '--git-dir=' . $repoPath,
                'diff-tree',
                '--no-commit-id',
                '-r',
                '--raw',
                '--root',
                '--find-renames',
                $sha,
            ]);
            $rawMeta = $rawRes->isSuccess() ? GitDiffParser::parseRawTree($rawRes->stdout) : [];

            $patchRes = $this->runner->run([
                '--git-dir=' . $repoPath,
                'show',
                '--format=',
                '--patch',
                '--find-renames',
                '--unified=3',
                $sha,
            ]);
            $files = $patchRes->isSuccess()
                ? $this->attachTotalLines(
                    $repoPath,
                    GitDiffParser::parseUnifiedDiff($patchRes->stdout, $rawMeta, $testPatterns),
                )
                : [];

            $additions = 0;
            $deletions = 0;
            foreach ($files as $file) {
                $additions += $file['additions'];
                $deletions += $file['deletions'];
            }

            $commits[] = [
                'index' => $offset + $idx,
                'sha' => $sha,
                'short_sha' => $meta['short_sha'],
                'title' => $meta['title'],
                'description' => $meta['description'],
                'body' => $meta['description'],
                'author_name' => $meta['author_name'],
                'author_email' => $meta['author_email'],
                'committed_at' => $meta['committed_at'],
                'additions' => $additions,
                'deletions' => $deletions,
                'files' => $files,
            ];
        }

        return [
            'mode' => 'commits',
            'head_sha' => $headSha,
            'base_sha' => $baseSha,
            'target_branch' => $targetBranch,
            'total_blocks' => $total,
            'offset' => $offset,
            'limit' => $effectiveLimit,
            'has_more' => ($offset + count($commits)) < $total,
            'commits' => $commits,
            'files' => [],
        ];
    }

    /**
     * @return list<string>
     */
    private function candidateTokens(string $sharedToken, string $fallbackToken): array
    {
        $candidates = [];
        if ($sharedToken !== '') {
            $candidates[] = $sharedToken;
        }
        if ($fallbackToken !== '' && $fallbackToken !== $sharedToken) {
            $candidates[] = $fallbackToken;
        }
        if ($candidates === []) {
            $candidates[] = '';
        }

        return $candidates;
    }

    /**
     * @param list<string> $tokens
     */
    private function cloneMirrorWithFallback(
        int $projectId,
        string $repoPath,
        string $remoteUrl,
        array $tokens,
    ): void {
        $lastError = '';
        foreach ($tokens as $token) {
            $args = $this->authConfigArgs($token);
            $args[] = 'clone';
            $args[] = '--bare';
            $args[] = '--no-tags';
            $args[] = $remoteUrl;
            $args[] = $repoPath;

            $result = $this->runner->run($args, null, [], 180);
            if ($result->isSuccess()) {
                return;
            }

            $rawErr = trim($result->stderr !== '' ? $result->stderr : $result->stdout);
            $lastError = self::redactSecrets($rawErr, $token);
        }

        throw new RuntimeException(sprintf(
            'Git mirror clone failed for project %d: %s',
            $projectId,
            $lastError,
        ));
    }

    /**
     * @param list<string> $tokens
     */
    private function fetchMirrorWithFallback(
        int $projectId,
        string $repoPath,
        string $remoteUrl,
        array $tokens,
    ): void {
        $lastError = '';
        foreach ($tokens as $token) {
            $args = array_merge(
                $this->authConfigArgs($token),
                [
                    '--git-dir=' . $repoPath,
                    'fetch',
                    '--prune',
                    $remoteUrl,
                    '+refs/heads/*:refs/heads/*',
                    '+refs/merge-requests/*/head:refs/merge-requests/*/head',
                ],
            );

            $result = $this->runner->run($args, null, [], 120);
            if ($result->isSuccess()) {
                return;
            }

            $rawErr = trim($result->stderr !== '' ? $result->stderr : $result->stdout);
            $lastError = self::redactSecrets($rawErr, $token);
        }

        throw new RuntimeException(sprintf(
            'Git mirror fetch failed for project %d: %s',
            $projectId,
            $lastError,
        ));
    }

    /**
     * GitLab Git-over-HTTPS requires HTTP Basic auth (`oauth2:<token>`).
     * Passed ephemerally via `-c http.extraHeader=...` so credentials are never
     * written into `.git/config`.
     *
     * @return list<string>
     */
    private function authConfigArgs(string $token): array
    {
        if ($token === '') {
            return [];
        }

        return [
            '-c',
            'http.extraHeader=Authorization: Basic ' . base64_encode('oauth2:' . $token),
        ];
    }

    private function remoteHttpsUrl(string $projectPathWithNamespace): string
    {
        $base = rtrim($this->gitlabUrl(), '/');
        $cleanPath = ltrim(trim($projectPathWithNamespace), '/');
        if (substr($cleanPath, -4) !== '.git') {
            $cleanPath .= '.git';
        }

        return $base . '/' . $cleanPath;
    }

    private function resolveTargetRef(string $repoPath, string $targetBranch): null|string
    {
        $candidates = [
            'refs/heads/' . $targetBranch,
            'refs/remotes/origin/' . $targetBranch,
            $targetBranch,
        ];
        foreach ($candidates as $ref) {
            $res = $this->runner->run(['--git-dir=' . $repoPath, 'rev-parse', '--verify', $ref . '^{commit}']);
            if ($res->isSuccess()) {
                return $ref;
            }
        }

        return null;
    }

    private function resolveCommitRef(string $repoPath, string $ref): null|string
    {
        if ($ref === '') {
            return null;
        }
        $res = $this->runner->run(['--git-dir=' . $repoPath, 'rev-parse', '--verify', $ref . '^{commit}']);
        if (!$res->isSuccess()) {
            return null;
        }

        $sha = trim($res->stdout);

        return $sha !== '' ? $sha : null;
    }

    private function resolveMergeBase(
        string $repoPath,
        string $headSha,
        string $targetBranch,
        null|string $fallbackBaseSha = null,
    ): null|string {
        $targetRef = $this->resolveTargetRef($repoPath, $targetBranch);
        if ($targetRef !== null) {
            $res = $this->runner->run(['--git-dir=' . $repoPath, 'merge-base', $targetRef, $headSha]);
            if ($res->isSuccess()) {
                $sha = trim($res->stdout);
                if ($sha !== '') {
                    return $sha;
                }
            }
        }

        if ($fallbackBaseSha !== null && trim($fallbackBaseSha) !== '') {
            $fallbackCommit = $this->resolveCommitRef($repoPath, trim($fallbackBaseSha));
            if ($fallbackCommit !== null) {
                $res = $this->runner->run(['--git-dir=' . $repoPath, 'merge-base', $fallbackCommit, $headSha]);
                if ($res->isSuccess()) {
                    $sha = trim($res->stdout);
                    if ($sha !== '') {
                        return $sha;
                    }
                }

                return $fallbackCommit;
            }
        }

        return null;
    }

    private function gitlabUrl(): string
    {
        return $this->runtimeConfig !== null ? $this->runtimeConfig->gitlabUrl() : $this->config->gitlabUrl;
    }

    private function gitlabToken(): string
    {
        return $this->runtimeConfig !== null ? $this->runtimeConfig->gitlabToken() : $this->config->gitlabToken;
    }
}
