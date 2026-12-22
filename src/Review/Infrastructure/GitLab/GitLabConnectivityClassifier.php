<?php

declare(strict_types=1);

namespace App\Review\Infrastructure\GitLab;

use Throwable;

use function implode;
use function is_array;
use function is_scalar;
use function is_string;
use function json_decode;
use function json_encode;
use function preg_match;
use function sprintf;
use function str_contains;
use function str_replace;
use function strlen;
use function strtolower;
use function substr;
use function trim;

/**
 * Classifies GitLab HTTP responses and exceptions into VPN/connectivity state
 * while preserving actionable upstream error details (e.g. `insufficient_scope`).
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
     * Extracts a concise, human-readable upstream GitLab error message from a
     * JSON or plain-text response body, redacting `$redactToken` if present.
     *
     * @return array{detail: null|string, error_code: null|string, required_scope: null|string}
     */
    public static function extractUpstreamDetail(string $body, null|string $redactToken = null): array
    {
        $trimmed = trim($body);
        if ($trimmed === '') {
            return ['detail' => null, 'error_code' => null, 'required_scope' => null];
        }

        $errorCode = null;
        $requiredScope = null;
        $detail = null;

        $decoded = json_decode($trimmed, true);
        if (is_array($decoded)) {
            $errorCode = is_string($decoded['error'] ?? null) && trim($decoded['error']) !== ''
                ? trim($decoded['error'])
                : null;
            $description = is_string($decoded['error_description'] ?? null)
                && trim($decoded['error_description']) !== ''
                ? trim($decoded['error_description'])
                : null;
            $requiredScope = is_string($decoded['scope'] ?? null) && trim($decoded['scope']) !== ''
                ? trim($decoded['scope'])
                : null;

            $messageVal = $decoded['message'] ?? null;
            $message = null;
            if (is_string($messageVal) && trim($messageVal) !== '') {
                $message = trim($messageVal);
            } elseif (is_array($messageVal)) {
                $parts = [];
                foreach ($messageVal as $k => $v) {
                    if (is_array($v)) {
                        $flat = [];
                        foreach ($v as $item) {
                            if (is_scalar($item)) {
                                $flat[] = (string) $item;
                            }
                        }
                        if ($flat !== []) {
                            $joined = implode(', ', $flat);
                            $parts[] = is_string($k) ? sprintf('%s: %s', $k, $joined) : $joined;
                        }
                    } elseif (is_scalar($v)) {
                        $parts[] = is_string($k) ? sprintf('%s: %s', $k, (string) $v) : (string) $v;
                    }
                }
                if ($parts !== []) {
                    $message = implode('; ', $parts);
                } else {
                    $encoded = json_encode($messageVal);
                    $message = $encoded !== false ? $encoded : null;
                }
            }

            if ($errorCode === 'insufficient_scope') {
                $scopeHint = $requiredScope !== null
                    ? sprintf('requires "%s" scope', $requiredScope)
                    : 'token is missing required scope (needs "api" scope for write actions)';
                $detail = $description !== null
                    ? sprintf('insufficient_scope (%s): %s', $scopeHint, $description)
                    : sprintf('insufficient_scope (%s)', $scopeHint);
            } elseif ($errorCode !== null && $description !== null) {
                $detail = sprintf('%s: %s', $errorCode, $description);
            } elseif ($message !== null) {
                $detail = $message;
            } elseif ($description !== null) {
                $detail = $description;
            } elseif ($errorCode !== null) {
                $detail = $errorCode;
            }
        } else {
            // Strip HTML noise if a reverse proxy returned an HTML error page
            if (!str_contains(strtolower($trimmed), '<html')) {
                $detail = $trimmed;
            }
        }

        if ($detail !== null) {
            if ($redactToken !== null && trim($redactToken) !== '') {
                $detail = str_replace(trim($redactToken), '[REDACTED]', $detail);
            }
            if (strlen($detail) > 260) {
                $detail = substr($detail, 0, 257) . '...';
            }
        }

        return [
            'detail' => $detail,
            'error_code' => $errorCode,
            'required_scope' => $requiredScope,
        ];
    }

    /**
     * @return array{
     *   reachable: bool,
     *   vpn_down: bool,
     *   auth_error: bool,
     *   status_code: int,
     *   category: string,
     *   error: null|string,
     *   upstream_detail: null|string,
     *   error_code: null|string,
     *   required_scope: null|string
     * }
     */
    public static function classifyResponse(
        int $status,
        string $body = '',
        null|string $redactToken = null,
    ): array {
        $upstream = self::extractUpstreamDetail($body, $redactToken);

        if ($status === 0) {
            $fallback = trim($body) !== '' ? trim($body) : 'Network/DNS/timeout error reaching GitLab.';

            return [
                'reachable' => false,
                'vpn_down' => true,
                'auth_error' => false,
                'status_code' => 0,
                'category' => self::CATEGORY_VPN_DOWN,
                'error' => $upstream['detail'] ?? $fallback,
                'upstream_detail' => $upstream['detail'],
                'error_code' => $upstream['error_code'],
                'required_scope' => $upstream['required_scope'],
            ];
        }

        if ($status >= 500 && $status <= 599) {
            return [
                'reachable' => false,
                'vpn_down' => true,
                'auth_error' => false,
                'status_code' => $status,
                'category' => self::CATEGORY_VPN_DOWN,
                'error' => $upstream['detail'] !== null
                    ? sprintf('HTTP %d: %s', $status, $upstream['detail'])
                    : sprintf('GitLab returned HTTP %d.', $status),
                'upstream_detail' => $upstream['detail'],
                'error_code' => $upstream['error_code'],
                'required_scope' => $upstream['required_scope'],
            ];
        }

        if ($status === 401 || $status === 403) {
            $base = sprintf('GitLab authentication/permission error (HTTP %d)', $status);
            $error = $upstream['detail'] !== null
                ? sprintf('%s: %s', $base, $upstream['detail'])
                : $base . '. Check your token in Settings.';

            return [
                'reachable' => true,
                'vpn_down' => false,
                'auth_error' => true,
                'status_code' => $status,
                'category' => self::CATEGORY_AUTH_ERROR,
                'error' => $error,
                'upstream_detail' => $upstream['detail'],
                'error_code' => $upstream['error_code'],
                'required_scope' => $upstream['required_scope'],
            ];
        }

        if ($status >= 400 && $status <= 499) {
            $error = $upstream['detail'] !== null
                ? sprintf('GitLab returned HTTP %d: %s', $status, $upstream['detail'])
                : sprintf('GitLab returned HTTP %d.', $status);

            return [
                'reachable' => true,
                'vpn_down' => false,
                'auth_error' => false,
                'status_code' => $status,
                'category' => self::CATEGORY_CLIENT_ERROR,
                'error' => $error,
                'upstream_detail' => $upstream['detail'],
                'error_code' => $upstream['error_code'],
                'required_scope' => $upstream['required_scope'],
            ];
        }

        return [
            'reachable' => true,
            'vpn_down' => false,
            'auth_error' => false,
            'status_code' => $status,
            'category' => self::CATEGORY_OK,
            'error' => null,
            'upstream_detail' => null,
            'error_code' => null,
            'required_scope' => null,
        ];
    }

    /**
     * @return array{
     *   reachable: bool,
     *   vpn_down: bool,
     *   auth_error: bool,
     *   status_code: int,
     *   category: string,
     *   error: null|string,
     *   upstream_detail: null|string,
     *   error_code: null|string,
     *   required_scope: null|string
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
