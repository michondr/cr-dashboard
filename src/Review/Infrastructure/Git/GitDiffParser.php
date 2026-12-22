<?php

declare(strict_types=1);

namespace App\Review\Infrastructure\Git;

use function array_merge;
use function basename;
use function count;
use function ctype_digit;
use function explode;
use function fnmatch;
use function is_string;
use function ltrim;
use function max;
use function preg_match;
use function str_contains;
use function str_ends_with;
use function str_replace;
use function str_starts_with;
use function strcmp;
use function strlen;
use function strpos;
use function strtolower;
use function substr;
use function trim;
use function usort;

/**
 * Pure parser for unified `git diff` output and `git diff --raw` metadata,
 * plus configurable production-vs-test file partitioning.
 */
final class GitDiffParser
{
    /** @var list<string> */
    public const DEFAULT_TEST_PATTERNS = [
        'tests/',
        '*Test.*',
        '*.spec.*',
        '*.test.*',
    ];

    /**
     * Checks whether a repository-relative path matches any configured test
     * pattern (directory prefix ending in `/`, glob like `*Test.*`, or regex
     * wrapped in `/.../`).
     *
     * @param list<string> $patterns
     */
    public static function isTestFile(string $path, array $patterns = self::DEFAULT_TEST_PATTERNS): bool
    {
        $normalized = ltrim(str_replace('\\', '/', $path), '/');
        $lowerPath = strtolower($normalized);
        $base = basename($normalized);
        $lowerBase = strtolower($base);

        foreach ($patterns as $rawPattern) {
            $pattern = trim($rawPattern);
            if ($pattern === '') {
                continue;
            }

            if (strlen($pattern) >= 2 && str_starts_with($pattern, '/') && str_ends_with($pattern, '/')) {
                if (@preg_match($pattern . 'i', $normalized) === 1) {
                    return true;
                }
                continue;
            }

            $clean = ltrim(str_replace('\\', '/', $pattern), '/');
            $lowerPattern = strtolower($clean);
            if (str_ends_with($lowerPattern, '/')) {
                if (
                    str_starts_with($lowerPath, $lowerPattern)
                    || str_contains($lowerPath, '/' . $lowerPattern)
                ) {
                    return true;
                }
                continue;
            }

            if (fnmatch($lowerPattern, $lowerBase) || fnmatch($lowerPattern, $lowerPath)) {
                return true;
            }
        }

        return false;
    }

    /**
     * Parses `git diff --raw` / `git diff-tree -r --raw` lines into a map of
     * `newPath => ['status' => string, 'blob_sha' => string, 'old_path' => null|string]`.
     *
     * @return array<string, array{status: string, blob_sha: string, old_path: null|string}>
     */
    public static function parseRawTree(string $rawOutput): array
    {
        $result = [];
        $lines = explode("\n", str_replace("\r\n", "\n", $rawOutput));

        foreach ($lines as $line) {
            $line = trim($line);
            if ($line === '' || !str_starts_with($line, ':')) {
                continue;
            }
            $tabPos = strpos($line, "\t");
            if ($tabPos === false) {
                continue;
            }
            $metaPart = substr($line, 1, $tabPos - 1);
            $pathsPart = substr($line, $tabPos + 1);
            $metaCols = explode(' ', $metaPart);
            if (count($metaCols) < 5) {
                continue;
            }

            $newBlobSha = $metaCols[3];
            $statusCode = $metaCols[4];
            $pathCols = explode("\t", $pathsPart);

            $status = match (substr($statusCode, 0, 1)) {
                'A' => 'added',
                'D' => 'deleted',
                'R' => 'renamed',
                'C' => 'copied',
                default => 'modified',
            };

            if ($status === 'renamed' || $status === 'copied') {
                $oldPath = $pathCols[0];
                $newPath = $pathCols[1] ?? $oldPath;
            } else {
                $oldPath = $status === 'added' ? null : $pathCols[0];
                $newPath = $pathCols[0];
            }

            $result[$newPath] = [
                'status' => $status,
                'blob_sha' => $newBlobSha,
                'old_path' => $oldPath,
            ];
        }

        return $result;
    }

    /**
     * Parses `git diff --numstat -z` / `git diff-tree -r --numstat -z` output
     * into `newPath => ['additions' => int, 'deletions' => int, 'binary' => bool]`.
     *
     * @return array<string, array{additions: int, deletions: int, binary: bool}>
     */
    public static function parseNumstatZ(string $output): array
    {
        if ($output === '') {
            return [];
        }

        $tokens = explode("\0", $output);
        $count = count($tokens);
        $result = [];
        $i = 0;

        while ($i < $count) {
            $token = $tokens[$i];
            $i++;
            if ($token === '') {
                continue;
            }
            $cols = explode("\t", $token, 3);
            if (count($cols) < 3) {
                continue;
            }
            $addRaw = trim($cols[0]);
            $delRaw = trim($cols[1]);
            $pathPart = $cols[2];

            // With -z, renames emit `<add>\t<del>\t\0<old>\0<new>\0`
            if ($pathPart === '' && $i + 1 < $count) {
                $i++; // skip old path
                $newPath = $tokens[$i];
                $i++;
            } else {
                $newPath = $pathPart;
            }

            if ($newPath === '') {
                continue;
            }

            $binary = $addRaw === '-' || $delRaw === '-';
            $result[$newPath] = [
                'additions' => !$binary && ctype_digit($addRaw) ? (int) $addRaw : 0,
                'deletions' => !$binary && ctype_digit($delRaw) ? (int) $delRaw : 0,
                'binary' => $binary,
            ];
        }

        return $result;
    }

    /**
     * Builds lightweight manifest file metadata (NO hunks/diff lines) from
     * `parseRawTree()` + `parseNumstatZ()`, partitioned production-first then
     * test files matching `parseUnifiedDiff()`.
     *
     * @param array<string, array{status: string, blob_sha: string, old_path: null|string}> $rawMeta
     * @param array<string, array{additions: int, deletions: int, binary: bool}> $numstat
     * @param list<string> $testPatterns
     *
     * @return list<array{
     *   path: string,
     *   old_path: null|string,
     *   status: string,
     *   blob_sha: string,
     *   is_test: bool,
     *   additions: int,
     *   deletions: int,
     *   binary: bool,
     *   estimated_lines: int
     * }>
     */
    public static function buildManifestFiles(
        array $rawMeta,
        array $numstat,
        array $testPatterns = self::DEFAULT_TEST_PATTERNS,
    ): array {
        $prod = [];
        $tests = [];

        foreach ($rawMeta as $path => $meta) {
            $stats = $numstat[$path] ?? ['additions' => 0, 'deletions' => 0, 'binary' => false];
            $isTest = self::isTestFile($path, $testPatterns);
            $estLines = $stats['binary']
                ? 4
                : max(6, $stats['additions'] + $stats['deletions'] + 8);
            $entry = [
                'path' => $path,
                'old_path' => $meta['old_path'],
                'status' => $meta['status'],
                'blob_sha' => $meta['blob_sha'],
                'is_test' => $isTest,
                'additions' => $stats['additions'],
                'deletions' => $stats['deletions'],
                'binary' => $stats['binary'],
                'estimated_lines' => $estLines,
            ];
            if ($isTest) {
                $tests[] = $entry;
            } else {
                $prod[] = $entry;
            }
        }

        usort($prod, static fn (array $a, array $b): int => strcmp($a['path'], $b['path']));
        usort($tests, static fn (array $a, array $b): int => strcmp($a['path'], $b['path']));

        return array_merge($prod, $tests);
    }

    /**
     * Parses unified `git diff` patch output into structured file diffs,
     * enriches with blob SHAs from `$rawMeta`, and partitions files into
     * production files first (sorted by path) followed by test files (sorted by path).
     *
     * @param array<string, array{status: string, blob_sha: string, old_path: null|string}> $rawMeta
     * @param list<string> $testPatterns
     *
     * @return list<array{
     *   path: string,
     *   old_path: null|string,
     *   status: string,
     *   blob_sha: string,
     *   is_test: bool,
     *   additions: int,
     *   deletions: int,
     *   binary: bool,
     *   hunks: list<array{
     *     header: string,
     *     old_start: int,
     *     new_start: int,
     *     lines: list<array{type: string, old_no: null|int, new_no: null|int, text: string}>
     *   }>
     * }>
     */
    public static function parseUnifiedDiff(
        string $patch,
        array $rawMeta = [],
        array $testPatterns = self::DEFAULT_TEST_PATTERNS,
    ): array {
        $lines = explode("\n", str_replace("\r\n", "\n", $patch));
        $files = [];
        /** @var null|array{
         *   path: string,
         *   old_path: null|string,
         *   status: string,
         *   blob_sha: string,
         *   is_test: bool,
         *   additions: int,
         *   deletions: int,
         *   binary: bool,
         *   hunks: list<array{
         *     header: string,
         *     old_start: int,
         *     new_start: int,
         *     lines: list<array{type: string, old_no: null|int, new_no: null|int, text: string}>
         *   }>
         * } $currentFile
         */
        $currentFile = null;
        /** @var null|array{
         *   header: string,
         *   old_start: int,
         *   new_start: int,
         *   lines: list<array{type: string, old_no: null|int, new_no: null|int, text: string}>
         * } $currentHunk
         */
        $currentHunk = null;
        $oldLine = 0;
        $newLine = 0;

        $flushHunk = static function () use (&$currentFile, &$currentHunk): void {
            if ($currentFile !== null && $currentHunk !== null) {
                $currentFile['hunks'][] = $currentHunk;
                $currentHunk = null;
            }
        };

        $flushFile = static function () use (&$files, &$currentFile, $flushHunk): void {
            $flushHunk();
            if ($currentFile !== null) {
                $files[] = $currentFile;
                $currentFile = null;
            }
        };

        foreach ($lines as $line) {
            if (str_starts_with($line, 'diff --git ')) {
                $flushFile();
                $paths = self::extractGitDiffPaths($line);
                $path = $paths['new_path'];
                $meta = $rawMeta[$path] ?? null;

                $currentFile = [
                    'path' => $path,
                    'old_path' => $meta['old_path'] ?? $paths['old_path'],
                    'status' => $meta['status'] ?? 'modified',
                    'blob_sha' => $meta['blob_sha'] ?? '',
                    'is_test' => self::isTestFile($path, $testPatterns),
                    'additions' => 0,
                    'deletions' => 0,
                    'binary' => false,
                    'hunks' => [],
                ];
                continue;
            }

            if ($currentFile === null) {
                continue;
            }

            if (str_starts_with($line, 'new file mode ')) {
                $currentFile['status'] = 'added';
                continue;
            }
            if (str_starts_with($line, 'deleted file mode ')) {
                $currentFile['status'] = 'deleted';
                continue;
            }
            if (str_starts_with($line, 'rename from ')) {
                $currentFile['status'] = 'renamed';
                $currentFile['old_path'] = substr($line, 12);
                continue;
            }
            if (str_starts_with($line, 'rename to ')) {
                $currentFile['status'] = 'renamed';
                $currentFile['path'] = substr($line, 10);
                $currentFile['is_test'] = self::isTestFile($currentFile['path'], $testPatterns);
                continue;
            }
            if (str_starts_with($line, 'index ') && $currentFile['blob_sha'] === '') {
                if (preg_match('/^index [0-9a-f]+\.\.([0-9a-f]+)/', $line, $m) === 1) {
                    $currentFile['blob_sha'] = $m[1];
                }
                continue;
            }
            if (str_starts_with($line, 'Binary files ') || $line === 'GIT binary patch') {
                $currentFile['binary'] = true;
                continue;
            }
            if (str_starts_with($line, '--- ') || str_starts_with($line, '+++ ')) {
                continue;
            }

            if (str_starts_with($line, '@@ ')) {
                $flushHunk();
                $oldStart = 1;
                $newStart = 1;
                if (preg_match('/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/', $line, $m) === 1) {
                    $oldStart = (int) $m[1];
                    $newStart = (int) $m[2];
                }
                $oldLine = $oldStart;
                $newLine = $newStart;
                $currentHunk = [
                    'header' => $line,
                    'old_start' => $oldStart,
                    'new_start' => $newStart,
                    'lines' => [],
                ];
                continue;
            }

            if ($currentHunk === null) {
                continue;
            }

            if ($line === '\ No newline at end of file') {
                continue;
            }

            if (str_starts_with($line, '+')) {
                $currentFile['additions']++;
                $currentHunk['lines'][] = [
                    'type' => 'add',
                    'old_no' => null,
                    'new_no' => $newLine,
                    'text' => substr($line, 1),
                ];
                $newLine++;
            } elseif (str_starts_with($line, '-')) {
                $currentFile['deletions']++;
                $currentHunk['lines'][] = [
                    'type' => 'del',
                    'old_no' => $oldLine,
                    'new_no' => null,
                    'text' => substr($line, 1),
                ];
                $oldLine++;
            } elseif (str_starts_with($line, ' ')) {
                $currentHunk['lines'][] = [
                    'type' => 'ctx',
                    'old_no' => $oldLine,
                    'new_no' => $newLine,
                    'text' => substr($line, 1),
                ];
                $oldLine++;
                $newLine++;
            }
        }

        $flushFile();

        return self::partitionProductionFirst($files);
    }

    /**
     * Partitions files into production files first (sorted by path) and test
     * files second (sorted by path).
     *
     * @param list<array{
     *   path: string,
     *   old_path: null|string,
     *   status: string,
     *   blob_sha: string,
     *   is_test: bool,
     *   additions: int,
     *   deletions: int,
     *   binary: bool,
     *   hunks: list<array{
     *     header: string,
     *     old_start: int,
     *     new_start: int,
     *     lines: list<array{type: string, old_no: null|int, new_no: null|int, text: string}>
     *   }>
     * }> $files
     *
     * @return list<array{
     *   path: string,
     *   old_path: null|string,
     *   status: string,
     *   blob_sha: string,
     *   is_test: bool,
     *   additions: int,
     *   deletions: int,
     *   binary: bool,
     *   hunks: list<array{
     *     header: string,
     *     old_start: int,
     *     new_start: int,
     *     lines: list<array{type: string, old_no: null|int, new_no: null|int, text: string}>
     *   }>
     * }>
     */
    public static function partitionProductionFirst(array $files): array
    {
        $prod = [];
        $tests = [];
        foreach ($files as $file) {
            if ($file['is_test']) {
                $tests[] = $file;
            } else {
                $prod[] = $file;
            }
        }

        $byPath = static fn (array $a, array $b): int => strcmp(
            is_string($a['path'] ?? null) ? $a['path'] : '',
            is_string($b['path'] ?? null) ? $b['path'] : '',
        );
        usort($prod, $byPath);
        usort($tests, $byPath);

        return array_merge($prod, $tests);
    }

    /**
     * @return array{old_path: string, new_path: string}
     */
    private static function extractGitDiffPaths(string $headerLine): array
    {
        if (preg_match('/^diff --git "a\/(.+)" "b\/(.+)"$/', $headerLine, $m) === 1) {
            return ['old_path' => $m[1], 'new_path' => $m[2]];
        }
        if (preg_match('/^diff --git a\/(.+) b\/(.+)$/', $headerLine, $m) === 1) {
            return ['old_path' => $m[1], 'new_path' => $m[2]];
        }

        return ['old_path' => '', 'new_path' => ''];
    }
}
