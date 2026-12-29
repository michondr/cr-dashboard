<?php

declare(strict_types=1);

namespace App\Metrics;

use function preg_match;
use function rawurlencode;
use function rtrim;
use function trim;

final class JiraTicket
{
    public static function extract(string $title): null|string
    {
        if (preg_match('/^([A-Z][A-Z0-9]+-\d+)/', $title, $matches) === 1) {
            return $matches[1];
        }

        return null;
    }

    /**
     * Normalizes any Jira base URL (`https://example.atlassian.net`,
     * `https://example.atlassian.net/browse`, `https://example.atlassian.net/browse/`)
     * into a canonical `.../browse/` prefix, or returns `''` if empty/invalid.
     */
    public static function normalizeBrowseBaseUrl(string $raw): string
    {
        $trimmed = rtrim(trim($raw), '/');
        if ($trimmed === '' || preg_match('#^https?://#i', $trimmed) !== 1) {
            return '';
        }

        if (preg_match('#/browse$#i', $trimmed) !== 1) {
            $trimmed .= '/browse';
        }

        return $trimmed . '/';
    }

    public static function buildIssueUrl(string $baseUrl, string $issueKey): null|string
    {
        $base = self::normalizeBrowseBaseUrl($baseUrl);
        $key = trim($issueKey);
        if ($base === '' || $key === '') {
            return null;
        }

        return $base . rawurlencode($key);
    }
}
