<?php

declare(strict_types=1);

namespace App\Review\Infrastructure\GitLab;

use App\Config\AppConfig;
use App\Config\RuntimeConfig;
use App\Review\Infrastructure\Mercure\ApiCallActivityPublisher;
use RuntimeException;

use function count;
use function ctype_digit;
use function curl_error;
use function curl_exec;
use function curl_getinfo;
use function curl_init;
use function curl_setopt;
use function http_build_query;
use function is_array;
use function is_string;
use function json_decode;
use function json_encode;
use function max;
use function microtime;
use function rawurlencode;
use function rtrim;
use function sprintf;
use function str_starts_with;
use function strlen;
use function strtolower;
use function substr;
use function trim;
use function usleep;

/**
 * Minimal GitLab REST API v4 client. Every list endpoint is followed to its
 * last page via the `Link: rel="next"` header, and requests are throttled to
 * `GITLAB_RPS` (default 8/s).
 */
final class Client implements
    GitLabClientInterface,
    GitLabReviewActionClientInterface,
    GitLabCredentialProbeInterface
{
    /**
     * Seconds to wait for any single API request (connection + transfer).
     * A stalled or unreachable host fails with a curl error instead of hanging.
     */
    private const TIMEOUT_SECONDS = 20;

    private float $lastRequestAt = 0.0;

    public function __construct(
        private readonly AppConfig $config,
        private readonly null|RuntimeConfig $runtimeConfig = null,
        private readonly null|ApiCallActivityPublisher $activityPublisher = null,
    ) {
    }

    /**
     * @return list<array<string, mixed>>
     */
    public function groupProjects(string $groupPath): array
    {
        return $this->listAll(
            'groups/' . rawurlencode($groupPath) . '/projects',
            ['include_subgroups' => 'true', 'per_page' => 100],
        );
    }

    /**
     * @param array<string, int|string> $query
     *
     * @return list<array<string, mixed>>
     */
    public function groupMergeRequests(string $groupPath, array $query): array
    {
        return $this->listAll(
            'groups/' . rawurlencode($groupPath) . '/merge_requests',
            ['per_page' => 100] + $query,
        );
    }

    /**
     * @return array<string, mixed>
     */
    public function mergeRequest(int $projectId, int $iid): array
    {
        return $this->getMap(
            'projects/' . $projectId . '/merge_requests/' . $iid,
            ['include_diverged_commits_count' => 'true'],
        );
    }

    /**
     * @return array<string, mixed>
     */
    public function approvals(int $projectId, int $iid): array
    {
        return $this->getMap('projects/' . $projectId . '/merge_requests/' . $iid . '/approvals');
    }

    /**
     * @return list<array<string, mixed>>
     */
    public function discussions(int $projectId, int $iid): array
    {
        return $this->listAll(
            'projects/' . $projectId . '/merge_requests/' . $iid . '/discussions',
            ['per_page' => 100],
        );
    }

    /**
     * @return list<array<string, mixed>>
     */
    public function pipelines(int $projectId, int $iid): array
    {
        return $this->listAll('projects/' . $projectId . '/merge_requests/' . $iid . '/pipelines', ['per_page' => 100]);
    }

    /**
     * @return list<array<string, mixed>>
     */
    public function jobs(int $projectId, int $pipelineId): array
    {
        return $this->listAll('projects/' . $projectId . '/pipelines/' . $pipelineId . '/jobs', ['per_page' => 100]);
    }

    /**
     * @return list<array<string, mixed>>
     */
    public function commits(int $projectId, int $iid): array
    {
        return $this->listAll('projects/' . $projectId . '/merge_requests/' . $iid . '/commits', ['per_page' => 100]);
    }

    /**
     * @return array<string, mixed>
     */
    public function commitStats(int $projectId, string $sha): array
    {
        return $this->getMap('projects/' . $projectId . '/repository/commits/' . $sha, ['stats' => 'true']);
    }

    /**
     * All-time merge request count authored by the given user within the configured
     * group. Reads the `X-Total` header from a `per_page=1` probe (one request); falls
     * back to paginating `per_page=100` and counting when GitLab omits the header.
     */
    public function authorMergeRequestCount(int $authorId): int
    {
        $path = 'groups/' . rawurlencode($this->gitlabGroup()) . '/merge_requests';
        $probe = $this->requestUrl($this->buildUrl($path, [
            'author_id' => $authorId,
            'state' => 'all',
            'per_page' => 1,
        ]));
        $total = $this->headerInt($probe['headers'], 'X-Total');
        if ($total !== null) {
            return $total;
        }

        $count = 0;
        $url = $this->buildUrl($path, ['author_id' => $authorId, 'state' => 'all', 'per_page' => 100]);
        while ($url !== null) {
            $response = $this->requestUrl($url);
            $decoded = json_decode($response['body'], true);
            if (!is_array($decoded)) {
                throw new RuntimeException('GitLab returned invalid JSON for ' . $url);
            }
            $count += count($decoded);
            $url = LinkHeader::nextUrl($response['headers']);
        }

        return $count;
    }

    /**
     * Performs a GET without throwing on a non-2xx response, returning the raw
     * status, body and elapsed time. A transport failure (timeout, DNS, refused)
     * yields status 0 with the curl error in `body`. Used for connectivity probes.
     *
     * @param array<string, int|string> $query
     *
     * @return array{status: int, body: string, seconds: float}
     */
    public function rawGet(string $path, array $query = []): array
    {
        $this->throttle();
        $url = $this->buildUrl($path, $query);
        $start = microtime(true);

        try {
            $response = $this->execute($url, $this->gitlabToken(), 20);
        } catch (RuntimeException $e) {
            return ['status' => 0, 'body' => $e->getMessage(), 'seconds' => microtime(true) - $start];
        }

        return [
            'status' => $response['status'],
            'body' => $response['body'],
            'seconds' => microtime(true) - $start,
        ];
    }

    /**
     * Probes an explicit GitLab URL + token without persisting credentials.
     * Used by Settings connection tests and personal PAT verification.
     *
     * @param array<string, int|string> $query
     *
     * @return array{status: int, body: string, seconds: float}
     */
    public function probeWithCredentials(
        string $baseUrl,
        string $token,
        string $path,
        array $query = [],
        int $timeoutSeconds = 5,
    ): array {
        $url = rtrim($baseUrl, '/') . '/api/v4/' . $path;
        if ($query !== []) {
            $url .= '?' . http_build_query($query);
        }
        $start = microtime(true);

        try {
            $response = $this->execute($url, $token, $timeoutSeconds);
        } catch (RuntimeException $e) {
            return ['status' => 0, 'body' => $e->getMessage(), 'seconds' => microtime(true) - $start];
        }

        return [
            'status' => $response['status'],
            'body' => $response['body'],
            'seconds' => microtime(true) - $start,
        ];
    }

    /**
     * Resolves the owner of a personal GitLab PAT via `GET /api/v4/user`
     * without persisting the token.
     *
     * @return array{status: int, body: string, seconds: float}
     */
    public function verifyPersonalUser(string $personalToken): array
    {
        return $this->probeWithCredentials($this->gitlabUrl(), $personalToken, 'user', [], 10);
    }

    public function fetchMergeRequest(int $projectId, int $iid, string $personalToken): array
    {
        return $this->probeWithCredentials(
            $this->gitlabUrl(),
            $personalToken,
            'projects/' . $projectId . '/merge_requests/' . $iid,
            [],
            10,
        );
    }

    /**
     * Approves a merge request using the caller's personal GitLab PAT.
     *
     * @return array{status: int, body: string, seconds: float}
     */
    public function approveMergeRequest(int $projectId, int $iid, string $personalToken): array
    {
        return $this->executePersonalWrite(
            'POST',
            'projects/' . $projectId . '/merge_requests/' . $iid . '/approve',
            $personalToken,
        );
    }

    /**
     * Requests changes on a merge request using the caller's personal GitLab PAT:
     * unapproves if previously approved (ignoring 404), then submits GitLab's
     * `/request_changes` note quick-action.
     *
     * @return array{status: int, body: string, seconds: float}
     */
    public function requestChangesMergeRequest(
        int $projectId,
        int $iid,
        string $personalToken,
        string $note = '',
    ): array {
        $unapprove = $this->executePersonalWrite(
            'POST',
            'projects/' . $projectId . '/merge_requests/' . $iid . '/unapprove',
            $personalToken,
        );
        if (
            $unapprove['status'] === 0
            || $unapprove['status'] >= 500
            || $unapprove['status'] === 401
            || $unapprove['status'] === 403
        ) {
            return $unapprove;
        }

        $trimmed = trim($note);
        $bodyText = $trimmed !== '' ? $trimmed . "\n/request_changes" : '/request_changes';

        return $this->executePersonalWrite(
            'POST',
            'projects/' . $projectId . '/merge_requests/' . $iid . '/notes',
            $personalToken,
            ['body' => $bodyText],
        );
    }

    public function fetchMergeRequestDiscussions(
        int $projectId,
        int $iid,
        null|string $personalToken = null,
    ): array {
        $token = $personalToken !== null && trim($personalToken) !== ''
            ? trim($personalToken)
            : $this->gitlabToken();

        $path = 'projects/' . $projectId . '/merge_requests/' . $iid . '/discussions';
        $url = rtrim($this->gitlabUrl(), '/') . '/api/v4/' . $path . '?' . http_build_query(['per_page' => 100]);
        $start = microtime(true);
        $allDiscussions = [];
        $maxPages = 30;
        $page = 0;

        while ($url !== null && $page < $maxPages) {
            $page++;
            try {
                $response = $this->execute($url, $token, 15);
            } catch (RuntimeException $e) {
                return ['status' => 0, 'body' => $e->getMessage(), 'seconds' => microtime(true) - $start];
            }

            if ($response['status'] < 200 || $response['status'] >= 300) {
                return [
                    'status' => $response['status'],
                    'body' => $response['body'],
                    'seconds' => microtime(true) - $start,
                ];
            }

            $decoded = json_decode($response['body'], true);
            if (is_array($decoded)) {
                foreach ($decoded as $item) {
                    if (is_array($item)) {
                        $allDiscussions[] = $item;
                    }
                }
            }

            $url = LinkHeader::nextUrl($response['headers']);
        }

        $encoded = json_encode($allDiscussions);

        return [
            'status' => 200,
            'body' => $encoded === false ? '[]' : $encoded,
            'seconds' => microtime(true) - $start,
        ];
    }

    public function createInlineDiscussion(
        int $projectId,
        int $iid,
        string $personalToken,
        array $payload,
    ): array {
        return $this->executePersonalWrite(
            'POST',
            'projects/' . $projectId . '/merge_requests/' . $iid . '/discussions',
            $personalToken,
            $payload,
        );
    }

    public function replyToDiscussion(
        int $projectId,
        int $iid,
        string $discussionId,
        string $personalToken,
        string $body,
    ): array {
        return $this->executePersonalWrite(
            'POST',
            'projects/' . $projectId . '/merge_requests/' . $iid
                . '/discussions/' . rawurlencode($discussionId) . '/notes',
            $personalToken,
            ['body' => $body],
        );
    }

    public function resolveDiscussion(
        int $projectId,
        int $iid,
        string $discussionId,
        string $personalToken,
        bool $resolved,
    ): array {
        return $this->executePersonalWrite(
            'PUT',
            'projects/' . $projectId . '/merge_requests/' . $iid
                . '/discussions/' . rawurlencode($discussionId),
            $personalToken,
            ['resolved' => $resolved],
        );
    }

    public function updateDiscussionNote(
        int $projectId,
        int $iid,
        string $discussionId,
        string $noteId,
        string $personalToken,
        string $body,
    ): array {
        return $this->executePersonalWrite(
            'PUT',
            'projects/' . $projectId . '/merge_requests/' . $iid
                . '/discussions/' . rawurlencode($discussionId)
                . '/notes/' . rawurlencode($noteId),
            $personalToken,
            ['body' => $body],
        );
    }

    public function deleteDiscussionNote(
        int $projectId,
        int $iid,
        string $discussionId,
        string $noteId,
        string $personalToken,
    ): array {
        return $this->executePersonalWrite(
            'DELETE',
            'projects/' . $projectId . '/merge_requests/' . $iid
                . '/discussions/' . rawurlencode($discussionId)
                . '/notes/' . rawurlencode($noteId),
            $personalToken,
        );
    }

    /**
     * @param non-empty-string $method
     * @param null|array<string, mixed> $jsonBody
     *
     * @return array{status: int, body: string, seconds: float}
     */
    private function executePersonalWrite(
        string $method,
        string $path,
        string $personalToken,
        null|array $jsonBody = null,
        int $timeoutSeconds = 15,
    ): array {
        $url = rtrim($this->gitlabUrl(), '/') . '/api/v4/' . $path;
        $start = microtime(true);

        try {
            $response = $this->executeWithMethod($method, $url, $personalToken, $timeoutSeconds, $jsonBody);
        } catch (RuntimeException $e) {
            return ['status' => 0, 'body' => $e->getMessage(), 'seconds' => microtime(true) - $start];
        }

        return [
            'status' => $response['status'],
            'body' => $response['body'],
            'seconds' => microtime(true) - $start,
        ];
    }

    /**
     * @param non-empty-string $method
     * @param null|array<string, mixed> $jsonBody
     *
     * @return array{status: int, body: string, headers: list<string>}
     */
    private function executeWithMethod(
        string $method,
        string $url,
        string $token,
        int $timeoutSeconds,
        null|array $jsonBody = null,
    ): array {
        $handle = curl_init($url);
        if ($handle === false) {
            throw GitLabException::transportError('Unable to initialize curl for GitLab request.');
        }

        $headers = [];
        $requestHeaders = [
            'PRIVATE-TOKEN: ' . $token,
            'Accept: application/json',
        ];
        curl_setopt($handle, CURLOPT_RETURNTRANSFER, true);
        curl_setopt($handle, CURLOPT_CONNECTTIMEOUT, $timeoutSeconds);
        curl_setopt($handle, CURLOPT_TIMEOUT, $timeoutSeconds);
        curl_setopt($handle, CURLOPT_CUSTOMREQUEST, $method);

        if ($jsonBody !== null) {
            $encoded = json_encode($jsonBody);
            $requestHeaders[] = 'Content-Type: application/json';
            curl_setopt($handle, CURLOPT_POSTFIELDS, $encoded === false ? '{}' : $encoded);
        }

        curl_setopt($handle, CURLOPT_HTTPHEADER, $requestHeaders);
        curl_setopt($handle, CURLOPT_HEADERFUNCTION, static function ($handle, string $header) use (&$headers): int {
            $headers[] = $header;

            return strlen($header);
        });

        $this->activityPublisher?->recordCall(ApiCallActivityPublisher::SERVICE_GITLAB, $method);
        $body = curl_exec($handle);
        if (!is_string($body)) {
            throw GitLabException::transportError('GitLab request failed: ' . curl_error($handle));
        }
        $status = (int) curl_getinfo($handle, CURLINFO_RESPONSE_CODE);

        return ['status' => $status, 'body' => $body, 'headers' => $headers];
    }

    /**
     * @param array<string, int|string> $query
     *
     * @return list<array<string, mixed>>
     */
    private function listAll(string $path, array $query = []): array
    {
        $result = [];
        $url = $this->buildUrl($path, $query);

        while ($url !== null) {
            $response = $this->requestUrl($url);
            $decoded = json_decode($response['body'], true);
            if (!is_array($decoded)) {
                throw new RuntimeException('GitLab returned invalid JSON for ' . $url);
            }
            /** @var array<string, mixed> $item */
            foreach ($decoded as $item) {
                if (is_array($item)) {
                    $result[] = $item;
                }
            }
            $url = LinkHeader::nextUrl($response['headers']);
        }

        return $result;
    }

    /**
     * @param array<string, int|string> $query
     *
     * @return array<string, mixed>
     */
    private function getMap(string $path, array $query = []): array
    {
        $response = $this->requestUrl($this->buildUrl($path, $query));
        $decoded = json_decode($response['body'], true);
        if (!is_array($decoded)) {
            throw new RuntimeException('GitLab returned invalid JSON for ' . $path);
        }
        /** @var array<string, mixed> $decoded */

        return $decoded;
    }

    /**
     * @param array<string, int|string> $query
     */
    private function buildUrl(string $path, array $query = []): string
    {
        $url = rtrim($this->gitlabUrl(), '/') . '/api/v4/' . $path;
        if ($query !== []) {
            $url .= '?' . http_build_query($query);
        }

        return $url;
    }

    /**
     * @return array{status: int, body: string, headers: list<string>}
     */
    private function requestUrl(string $url): array
    {
        $this->throttle();
        $response = $this->execute($url, $this->gitlabToken(), self::TIMEOUT_SECONDS);

        $status = $response['status'];
        if ($status < 200 || $status >= 300) {
            throw GitLabException::httpError(
                $status,
                sprintf(
                    'GitLab API error %d for %s: %s',
                    $status,
                    $url,
                    $this->clipBody($response['body']),
                ),
            );
        }

        return $response;
    }

    /**
     * Runs a single curl request with the given timeout. Returns the status,
     * body and headers even for non-2xx responses; only transport-level failures
     * (timeout, DNS, connection refused) throw.
     *
     * @return array{status: int, body: string, headers: list<string>}
     */
    private function execute(string $url, string $token, int $timeoutSeconds): array
    {
        $handle = curl_init($url);
        if ($handle === false) {
            throw GitLabException::transportError('Unable to initialize curl for GitLab request.');
        }

        $headers = [];
        curl_setopt($handle, CURLOPT_RETURNTRANSFER, true);
        curl_setopt($handle, CURLOPT_CONNECTTIMEOUT, $timeoutSeconds);
        curl_setopt($handle, CURLOPT_TIMEOUT, $timeoutSeconds);
        curl_setopt($handle, CURLOPT_HTTPHEADER, [
            'PRIVATE-TOKEN: ' . $token,
            'Accept: application/json',
        ]);
        curl_setopt($handle, CURLOPT_HEADERFUNCTION, static function ($handle, string $header) use (&$headers): int {
            $headers[] = $header;

            return strlen($header);
        });

        $this->activityPublisher?->recordCall(ApiCallActivityPublisher::SERVICE_GITLAB, 'GET');
        $body = curl_exec($handle);
        if (!is_string($body)) {
            throw GitLabException::transportError('GitLab request failed: ' . curl_error($handle));
        }
        $status = (int) curl_getinfo($handle, CURLINFO_RESPONSE_CODE);

        $this->lastRequestAt = microtime(true);

        return ['status' => $status, 'body' => $body, 'headers' => $headers];
    }

    /**
     * Trims an error response body to a log-friendly length for diagnostics.
     */
    private function clipBody(string $body): string
    {
        $trimmed = trim($body);
        if (strlen($trimmed) <= 200) {
            return $trimmed;
        }

        return substr($trimmed, 0, 200) . '...';
    }

    /**
     * Reads an integer-valued response header (case-insensitive name), or null when
     * the header is absent or not a positive integer.
     *
     * @param list<string> $headers
     */
    private function headerInt(array $headers, string $name): null|int
    {
        $prefix = strtolower($name) . ':';
        foreach ($headers as $header) {
            if (str_starts_with(strtolower($header), $prefix)) {
                $value = trim(substr($header, strlen($prefix)));
                if ($value !== '' && ctype_digit($value)) {
                    return (int) $value;
                }
            }
        }

        return null;
    }

    private function throttle(): void
    {
        $interval = 1.0 / max(0.1, $this->gitlabRps());
        $elapsed = microtime(true) - $this->lastRequestAt;
        $sleepSeconds = $interval - $elapsed;
        if ($sleepSeconds > 0.0) {
            usleep((int) ($sleepSeconds * 1_000_000));
        }
    }

    private function gitlabUrl(): string
    {
        return $this->runtimeConfig !== null ? $this->runtimeConfig->gitlabUrl() : $this->config->gitlabUrl;
    }

    private function gitlabGroup(): string
    {
        return $this->runtimeConfig !== null ? $this->runtimeConfig->gitlabGroup() : $this->config->gitlabGroup;
    }

    private function gitlabToken(): string
    {
        return $this->runtimeConfig !== null ? $this->runtimeConfig->gitlabToken() : $this->config->gitlabToken;
    }

    private function gitlabRps(): float
    {
        return $this->runtimeConfig !== null ? $this->runtimeConfig->gitlabRps() : $this->config->gitlabRps;
    }
}
