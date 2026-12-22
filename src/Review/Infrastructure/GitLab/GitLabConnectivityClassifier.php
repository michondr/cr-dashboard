<?php

declare(strict_types=1);

namespace App\Review\Infrastructure\GitLab;

use Throwable;

use function preg_match;
use function sprintf;
use function str_contains;
use function strtolower;
use function trim;

/**
 * Classifies GitLab HTTP responses and exceptions into VPN/connectivity state.
 *
 * Critical invariant:
 * - Network / DNS / timeout / connection errors (status 0) and HTTP 5xx
 *   trigger VPN-down (`vpn_down: true`).
 * - HTTP 401 and 403 NEVER trigger VPN-down (`vpn_down: false, auth_error: true`).
 * - Other HTTP 4xx responses also prove GitLab is reachable over the network
 *   (`vpn_down: false, reachable: true`).
 */
final class GitLabConnectivityClassifier
{
    public const CATEGORY_OK = 'ok';
    public const CATEGORY_VPN_DOWN = 'vpn_down';
    public const CATEGORY_AUTH_ERROR = 'auth_error';
    public const CATEGORY_CLIENT_ERROR = 'client_error';

    /**
     * @return array{
     *   reachable: bool,
     *   vpn_down: bool,
     *   auth_error: bool,
     *   status_code: int,
     *   category: string,
     *   error: null|string
     * }
     */
    public static function classifyResponse(int $status, string $body = ''): array
    {
        if ($status === 0) {
            return [
                'reachable' => false,
                'vpn_down' => true,
                'auth_error' => false,
                'status_code' => 0,
                'category' => self::CATEGORY_VPN_DOWN,
                'error' => trim($body) !== '' ? trim($body) : 'Network/DNS/timeout error reaching GitLab.',
            ];
        }

        if ($status >= 500 && $status <= 599) {
            return [
                'reachable' => false,
                'vpn_down' => true,
                'auth_error' => false,
                'status_code' => $status,
                'category' => self::CATEGORY_VPN_DOWN,
                'error' => trim($body) !== ''
                    ? sprintf('HTTP %d: %s', $status, trim($body))
                    : sprintf('GitLab returned HTTP %d.', $status),
            ];
        }

        if ($status === 401 || $status === 403) {
            return [
                'reachable' => true,
                'vpn_down' => false,
                'auth_error' => true,
                'status_code' => $status,
                'category' => self::CATEGORY_AUTH_ERROR,
                'error' => sprintf(
                    'GitLab authentication/permission error (HTTP %d). Check your sync token in Settings.',
                    $status,
                ),
            ];
        }

        if ($status >= 400 && $status <= 499) {
            return [
                'reachable' => true,
                'vpn_down' => false,
                'auth_error' => false,
                'status_code' => $status,
                'category' => self::CATEGORY_CLIENT_ERROR,
                'error' => sprintf('GitLab returned HTTP %d.', $status),
            ];
        }

        return [
            'reachable' => true,
            'vpn_down' => false,
            'auth_error' => false,
            'status_code' => $status,
            'category' => self::CATEGORY_OK,
            'error' => null,
        ];
    }

    /**
     * @return array{
     *   reachable: bool,
     *   vpn_down: bool,
     *   auth_error: bool,
     *   status_code: int,
     *   category: string,
     *   error: null|string
     * }
     */
    public static function classifyThrowable(Throwable $e): array
    {
        if ($e instanceof GitLabException) {
            if ($e->isTransportError()) {
                return self::classifyResponse(0, $e->getMessage());
            }

            $status = $e->statusCode();
            if ($status !== null && $status > 0) {
                return self::classifyResponse($status, $e->getMessage());
            }
        }

        $message = $e->getMessage();
        if (preg_match('/GitLab API error (\d{3})\b/', $message, $matches) === 1) {
            return self::classifyResponse((int) $matches[1], $message);
        }

        $lower = strtolower($message);
        if (
            str_contains($lower, 'timed out')
            || str_contains($lower, 'timeout')
            || str_contains($lower, 'could not resolve')
            || str_contains($lower, 'failed to connect')
            || str_contains($lower, 'connection refused')
            || str_contains($lower, 'network is unreachable')
            || str_contains($lower, 'gitlab request failed')
        ) {
            return self::classifyResponse(0, $message);
        }

        // Fallback: unknown runtime failure during GitLab I/O is treated as unreachable.
        return self::classifyResponse(0, $message);
    }
}
