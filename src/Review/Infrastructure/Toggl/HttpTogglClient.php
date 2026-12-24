<?php

declare(strict_types=1);

namespace App\Review\Infrastructure\Toggl;

use App\Review\Infrastructure\Mercure\ApiCallActivityPublisher;

use function base64_encode;
use function curl_error;
use function curl_exec;
use function curl_getinfo;
use function curl_init;
use function curl_setopt;
use function is_string;
use function json_encode;
use function sprintf;

use const CURLINFO_RESPONSE_CODE;
use const CURLOPT_CONNECTTIMEOUT;
use const CURLOPT_CUSTOMREQUEST;
use const CURLOPT_HTTPHEADER;
use const CURLOPT_POSTFIELDS;
use const CURLOPT_RETURNTRANSFER;
use const CURLOPT_TIMEOUT;

final class HttpTogglClient implements TogglClientInterface
{
    private const API_BASE = 'https://api.track.toggl.com/api/v9';
    private const TIMEOUT_SECONDS = 15;

    public function __construct(private readonly null|ApiCallActivityPublisher $activityPublisher = null)
    {
    }

    public function createTimeEntry(string $apiToken, int $workspaceId, array $payload): array
    {
        return $this->request(
            'POST',
            sprintf('%s/workspaces/%d/time_entries', self::API_BASE, $workspaceId),
            $apiToken,
            $payload,
        );
    }

    public function fetchWorkspaces(string $apiToken): array
    {
        return $this->request(
            'GET',
            self::API_BASE . '/me/workspaces',
            $apiToken,
            null,
        );
    }

    public function fetchMeWithRelatedData(string $apiToken): array
    {
        return $this->request(
            'GET',
            self::API_BASE . '/me?with_related_data=true',
            $apiToken,
            null,
        );
    }

    /**
     * @param non-empty-string $method
     * @param null|array<string, mixed> $jsonBody
     *
     * @return array{status: int, body: string}
     */
    private function request(string $method, string $url, string $apiToken, null|array $jsonBody): array
    {
        $handle = curl_init($url);
        if ($handle === false) {
            return ['status' => 0, 'body' => 'Unable to initialize curl for Toggl request.'];
        }

        $headers = [
            'Authorization: Basic ' . base64_encode($apiToken . ':api_token'),
            'Accept: application/json',
        ];
        curl_setopt($handle, CURLOPT_RETURNTRANSFER, true);
        curl_setopt($handle, CURLOPT_CONNECTTIMEOUT, self::TIMEOUT_SECONDS);
        curl_setopt($handle, CURLOPT_TIMEOUT, self::TIMEOUT_SECONDS);
        curl_setopt($handle, CURLOPT_CUSTOMREQUEST, $method);

        if ($jsonBody !== null) {
            $encoded = json_encode($jsonBody);
            $headers[] = 'Content-Type: application/json';
            curl_setopt($handle, CURLOPT_POSTFIELDS, $encoded === false ? '{}' : $encoded);
        }
        curl_setopt($handle, CURLOPT_HTTPHEADER, $headers);

        $this->activityPublisher?->recordCall(ApiCallActivityPublisher::SERVICE_TOGGL, $method);

        $body = curl_exec($handle);
        if (!is_string($body)) {
            return ['status' => 0, 'body' => 'Toggl request failed: ' . curl_error($handle)];
        }
        $status = (int) curl_getinfo($handle, CURLINFO_RESPONSE_CODE);

        return ['status' => $status, 'body' => $body];
    }
}
