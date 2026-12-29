<?php

declare(strict_types=1);

namespace App\Controller;

use App\Review\Domain\MergeRequest\MergeRequestRepository;
use App\Review\Infrastructure\GitLab\GitLabConnectivityClassifier;
use App\Review\Infrastructure\GitLab\GitLabException;
use App\Review\Infrastructure\GitLab\GitLabHealthService;
use App\Review\Infrastructure\GitLab\GitLabReviewActionClientInterface;
use Doctrine\DBAL\Connection;
use Symfony\Component\HttpFoundation\JsonResponse;
use Symfony\Component\HttpFoundation\Request;
use Symfony\Component\Routing\Attribute\Route;

use function array_key_exists;
use function ctype_digit;
use function is_array;
use function is_bool;
use function is_int;
use function is_numeric;
use function is_string;
use function json_decode;
use function parse_url;
use function rtrim;
use function sprintf;
use function str_starts_with;
use function strtolower;
use function time;
use function trim;

/**
 * Phase 4 Inline GitLab Discussions endpoints:
 *  - GET    /api/mrs/{id}/discussions
 *  - POST   /api/mrs/{id}/discussions                                   (personal PAT)
 *  - POST   /api/mrs/{id}/discussions/{discussionId}/notes              (personal PAT)
 *  - PUT    /api/mrs/{id}/discussions/{discussionId}/notes/{noteId}     (personal PAT)
 *  - DELETE /api/mrs/{id}/discussions/{discussionId}/notes/{noteId}     (personal PAT)
 *  - PATCH  /api/mrs/{id}/discussions/{discussionId}                    (personal PAT)
 */
final class DiscussionController
{
    /** @var array<string, null|string> */
    private array $userAvatarCache = [];

    public function __construct(
        private readonly MergeRequestRepository $mergeRequests,
        private readonly GitLabReviewActionClientInterface $reviewClient,
        private readonly GitLabHealthService $healthService,
        private readonly null|Connection $connection = null,
    ) {
    }

    #[Route(
        '/api/mrs/{id}/discussions',
        name: 'api_mr_discussions_list',
        methods: ['GET'],
        requirements: ['id' => '\d+'],
    )]
    public function list(int $id, Request $request): JsonResponse
    {
        $mr = $this->mergeRequests->findById($id);
        if ($mr === null) {
            return new JsonResponse(['error' => 'Merge request not found.'], 404);
        }

        $pat = trim((string) $request->headers->get('X-GitLab-Token', ''));
        $now = time();
        $probe = $this->reviewClient->fetchMergeRequestDiscussions(
            (int) $mr['project_id'],
            (int) $mr['iid'],
            $pat !== '' ? $pat : null,
        );

        $error = $this->errorResponseForProbe($probe, $now, 'Failed to fetch discussions.', $pat);
        if ($error !== null) {
            return $error;
        }
        $this->healthService->reportSuccess($now);

        $decoded = json_decode($probe['body'], true);
        if (!is_array($decoded)) {
            return new JsonResponse(['discussions' => []]);
        }

        $mrWebUrl = is_string($mr['web_url'] ?? null) ? trim($mr['web_url']) : '';
        $discussions = [];
        foreach ($decoded as $raw) {
            if (!is_array($raw)) {
                continue;
            }
            /** @var array<string, mixed> $raw */
            $normalized = $this->normalizeDiscussion($raw, $mrWebUrl);
            if ($normalized !== null) {
                $discussions[] = $normalized;
            }
        }

        return new JsonResponse([
            'mr_id' => $id,
            'discussions' => $discussions,
        ]);
    }

    #[Route(
        '/api/mrs/{id}/discussions',
        name: 'api_mr_discussions_create',
        methods: ['POST'],
        requirements: ['id' => '\d+'],
    )]
    public function create(int $id, Request $request): JsonResponse
    {
        $pat = trim((string) $request->headers->get('X-GitLab-Token', ''));
        if ($pat === '') {
            return $this->missingPatResponse();
        }

        $mr = $this->mergeRequests->findById($id);
        if ($mr === null) {
            return new JsonResponse(['ok' => false, 'error' => 'Merge request not found.'], 404);
        }

        $input = $this->decodeJson($request);
        if ($input === null) {
            return new JsonResponse(['ok' => false, 'error' => 'Invalid JSON payload.'], 400);
        }

        $body = is_string($input['body'] ?? null) ? trim($input['body']) : '';
        if ($body === '') {
            return new JsonResponse(['ok' => false, 'error' => 'Comment body is required.'], 400);
        }

        $payload = ['body' => $body];
        $filePath = is_string($input['file_path'] ?? null) ? trim($input['file_path']) : '';
        if ($filePath !== '') {
            $oldPath = is_string($input['old_path'] ?? null) && trim($input['old_path']) !== ''
                ? trim($input['old_path'])
                : $filePath;
            $headSha = is_string($input['head_sha'] ?? null) && trim($input['head_sha']) !== ''
                ? trim($input['head_sha'])
                : (is_string($mr['head_sha'] ?? null) ? $mr['head_sha'] : '');
            $baseSha = is_string($input['base_sha'] ?? null) && trim($input['base_sha']) !== ''
                ? trim($input['base_sha'])
                : $headSha;
            $startSha = is_string($input['start_sha'] ?? null) && trim($input['start_sha']) !== ''
                ? trim($input['start_sha'])
                : $baseSha;

            $position = [
                'position_type' => 'text',
                'base_sha' => $baseSha,
                'start_sha' => $startSha,
                'head_sha' => $headSha,
                'old_path' => $oldPath,
                'new_path' => $filePath,
            ];
            if (is_numeric($input['new_line'] ?? null) && (int) $input['new_line'] > 0) {
                $position['new_line'] = (int) $input['new_line'];
            }
            if (is_numeric($input['old_line'] ?? null) && (int) $input['old_line'] > 0) {
                $position['old_line'] = (int) $input['old_line'];
            }
            if (
                !$this->hasPositionLine($position)
                && is_numeric($input['line_no'] ?? null)
                && (int) $input['line_no'] > 0
            ) {
                $position['new_line'] = (int) $input['line_no'];
            }
            $payload['position'] = $position;
        }

        $now = time();
        $probe = $this->reviewClient->createInlineDiscussion(
            (int) $mr['project_id'],
            (int) $mr['iid'],
            $pat,
            $payload,
        );
        $error = $this->errorResponseForProbe($probe, $now, 'Failed to create inline discussion.', $pat);
        if ($error !== null) {
            return $error;
        }
        $this->healthService->reportSuccess($now);

        $mrWebUrl = is_string($mr['web_url'] ?? null) ? trim($mr['web_url']) : '';
        $decoded = json_decode($probe['body'], true);
        $discussion = is_array($decoded) ? $this->normalizeDiscussion($decoded, $mrWebUrl) : null;

        return new JsonResponse([
            'ok' => true,
            'discussion' => $discussion,
        ], 201);
    }

    #[Route(
        '/api/mrs/{id}/discussions/{discussionId}/notes',
        name: 'api_mr_discussion_reply',
        methods: ['POST'],
        requirements: ['id' => '\d+', 'discussionId' => '[A-Za-z0-9_-]+'],
    )]
    public function reply(int $id, string $discussionId, Request $request): JsonResponse
    {
        $pat = trim((string) $request->headers->get('X-GitLab-Token', ''));
        if ($pat === '') {
            return $this->missingPatResponse();
        }

        $mr = $this->mergeRequests->findById($id);
        if ($mr === null) {
            return new JsonResponse(['ok' => false, 'error' => 'Merge request not found.'], 404);
        }

        $input = $this->decodeJson($request);
        if ($input === null) {
            return new JsonResponse(['ok' => false, 'error' => 'Invalid JSON payload.'], 400);
        }

        $body = is_string($input['body'] ?? null) ? trim($input['body']) : '';
        if ($body === '') {
            return new JsonResponse(['ok' => false, 'error' => 'Reply body is required.'], 400);
        }

        $now = time();
        $probe = $this->reviewClient->replyToDiscussion(
            (int) $mr['project_id'],
            (int) $mr['iid'],
            $discussionId,
            $pat,
            $body,
        );
        $error = $this->errorResponseForProbe($probe, $now, 'Failed to post reply.', $pat);
        if ($error !== null) {
            return $error;
        }
        $this->healthService->reportSuccess($now);

        $mrWebUrl = is_string($mr['web_url'] ?? null) ? trim($mr['web_url']) : '';
        $decoded = json_decode($probe['body'], true);
        $note = is_array($decoded) ? $this->normalizeNote($decoded, $mrWebUrl) : null;

        return new JsonResponse([
            'ok' => true,
            'discussion_id' => $discussionId,
            'note' => $note,
        ], 201);
    }

    #[Route(
        '/api/mrs/{id}/discussions/{discussionId}',
        name: 'api_mr_discussion_resolve',
        methods: ['PATCH'],
        requirements: ['id' => '\d+', 'discussionId' => '[A-Za-z0-9_-]+'],
    )]
    public function resolve(int $id, string $discussionId, Request $request): JsonResponse
    {
        $pat = trim((string) $request->headers->get('X-GitLab-Token', ''));
        if ($pat === '') {
            return $this->missingPatResponse();
        }

        $mr = $this->mergeRequests->findById($id);
        if ($mr === null) {
            return new JsonResponse(['ok' => false, 'error' => 'Merge request not found.'], 404);
        }

        $input = $this->decodeJson($request);
        if ($input === null || !is_bool($input['resolved'] ?? null)) {
            return new JsonResponse(['ok' => false, 'error' => 'Boolean "resolved" field is required.'], 400);
        }

        $resolved = $input['resolved'];
        $now = time();
        $probe = $this->reviewClient->resolveDiscussion(
            (int) $mr['project_id'],
            (int) $mr['iid'],
            $discussionId,
            $pat,
            $resolved,
        );
        $error = $this->errorResponseForProbe($probe, $now, 'Failed to update discussion resolution.', $pat);
        if ($error !== null) {
            return $error;
        }
        $this->healthService->reportSuccess($now);

        return new JsonResponse([
            'ok' => true,
            'id' => $discussionId,
            'resolved' => $resolved,
        ]);
    }

    #[Route(
        '/api/mrs/{id}/discussions/{discussionId}/notes/{noteId}',
        name: 'api_mr_discussion_note_update',
        methods: ['PUT'],
        requirements: ['id' => '\d+', 'discussionId' => '[A-Za-z0-9_-]+', 'noteId' => '\d+'],
    )]
    public function updateNote(int $id, string $discussionId, string $noteId, Request $request): JsonResponse
    {
        $pat = trim((string) $request->headers->get('X-GitLab-Token', ''));
        if ($pat === '') {
            return $this->missingPatResponse();
        }

        $mr = $this->mergeRequests->findById($id);
        if ($mr === null) {
            return new JsonResponse(['ok' => false, 'error' => 'Merge request not found.'], 404);
        }

        $input = $this->decodeJson($request);
        if ($input === null) {
            return new JsonResponse(['ok' => false, 'error' => 'Invalid JSON payload.'], 400);
        }

        $body = is_string($input['body'] ?? null) ? trim($input['body']) : '';
        if ($body === '') {
            return new JsonResponse(['ok' => false, 'error' => 'Note body is required.'], 400);
        }

        $now = time();
        $probe = $this->reviewClient->updateDiscussionNote(
            (int) $mr['project_id'],
            (int) $mr['iid'],
            $discussionId,
            $noteId,
            $pat,
            $body,
        );
        $error = $this->errorResponseForProbe($probe, $now, 'Failed to update discussion note.', $pat);
        if ($error !== null) {
            return $error;
        }
        $this->healthService->reportSuccess($now);

        $mrWebUrl = is_string($mr['web_url'] ?? null) ? trim($mr['web_url']) : '';
        $decoded = json_decode($probe['body'], true);
        $note = is_array($decoded) ? $this->normalizeNote($decoded, $mrWebUrl) : null;

        return new JsonResponse([
            'ok' => true,
            'discussion_id' => $discussionId,
            'note' => $note,
        ]);
    }

    #[Route(
        '/api/mrs/{id}/discussions/{discussionId}/notes/{noteId}',
        name: 'api_mr_discussion_note_delete',
        methods: ['DELETE'],
        requirements: ['id' => '\d+', 'discussionId' => '[A-Za-z0-9_-]+', 'noteId' => '\d+'],
    )]
    public function deleteNote(int $id, string $discussionId, string $noteId, Request $request): JsonResponse
    {
        $pat = trim((string) $request->headers->get('X-GitLab-Token', ''));
        if ($pat === '') {
            return $this->missingPatResponse();
        }

        $mr = $this->mergeRequests->findById($id);
        if ($mr === null) {
            return new JsonResponse(['ok' => false, 'error' => 'Merge request not found.'], 404);
        }

        $now = time();
        $probe = $this->reviewClient->deleteDiscussionNote(
            (int) $mr['project_id'],
            (int) $mr['iid'],
            $discussionId,
            $noteId,
            $pat,
        );
        $error = $this->errorResponseForProbe($probe, $now, 'Failed to delete discussion note.', $pat);
        if ($error !== null) {
            return $error;
        }
        $this->healthService->reportSuccess($now);

        return new JsonResponse([
            'ok' => true,
            'discussion_id' => $discussionId,
            'note_id' => $noteId,
        ]);
    }

    /**
     * @param array<array-key, mixed> $raw
     *
     * @return null|array<string, mixed>
     */
    private function normalizeDiscussion(array $raw, string $mrWebUrl = ''): null|array
    {
        $notesRaw = $raw['notes'] ?? null;
        if (!is_array($notesRaw)) {
            return null;
        }

        $notes = [];
        $filePath = null;
        $oldPath = null;
        $oldLine = null;
        $newLine = null;
        $headSha = null;
        $baseSha = null;
        $startSha = null;
        $resolvable = false;
        $resolved = true;

        foreach ($notesRaw as $noteRaw) {
            if (!is_array($noteRaw)) {
                continue;
            }
            if (($noteRaw['system'] ?? false) === true) {
                continue;
            }

            if (($noteRaw['resolvable'] ?? false) === true) {
                $resolvable = true;
                if (($noteRaw['resolved'] ?? false) === false) {
                    $resolved = false;
                }
            }

            $position = is_array($noteRaw['position'] ?? null)
                ? $noteRaw['position']
                : (is_array($noteRaw['original_position'] ?? null) ? $noteRaw['original_position'] : null);
            if ($filePath === null && is_array($position)) {
                $filePath = is_string($position['new_path'] ?? null)
                    ? $position['new_path']
                    : (is_string($position['old_path'] ?? null) ? $position['old_path'] : null);
                $oldPath = is_string($position['old_path'] ?? null) ? $position['old_path'] : null;
                $oldLine = is_numeric($position['old_line'] ?? null) ? (int) $position['old_line'] : null;
                $newLine = is_numeric($position['new_line'] ?? null) ? (int) $position['new_line'] : null;
                $headSha = is_string($position['head_sha'] ?? null) ? $position['head_sha'] : null;
                $baseSha = is_string($position['base_sha'] ?? null) ? $position['base_sha'] : null;
                $startSha = is_string($position['start_sha'] ?? null) ? $position['start_sha'] : null;
            }

            $notes[] = $this->normalizeNote($noteRaw, $mrWebUrl);
        }

        if ($notes === []) {
            return null;
        }

        $positionOut = $filePath !== null
            ? [
                'old_path' => $oldPath ?? $filePath,
                'new_path' => $filePath,
                'old_line' => $oldLine,
                'new_line' => $newLine,
                'head_sha' => $headSha,
                'base_sha' => $baseSha,
                'start_sha' => $startSha,
            ]
            : null;

        return [
            'id' => is_string($raw['id'] ?? null) || is_int($raw['id'] ?? null) ? (string) $raw['id'] : '',
            'file_path' => $filePath,
            'old_path' => $oldPath,
            'old_line' => $oldLine,
            'new_line' => $newLine,
            'line_no' => $newLine ?? $oldLine,
            'head_sha' => $headSha,
            'base_sha' => $baseSha,
            'start_sha' => $startSha,
            'position' => $positionOut,
            'resolvable' => $resolvable,
            'resolved' => $resolvable ? $resolved : false,
            'notes' => $notes,
        ];
    }

    /**
     * @param array<array-key, mixed> $note
     *
     * @return array<string, mixed>
     */
    private function normalizeNote(array $note, string $mrWebUrl = ''): array
    {
        $author = is_array($note['author'] ?? null) ? $note['author'] : [];
        $noteId = is_int($note['id'] ?? null) || is_string($note['id'] ?? null) ? trim((string) $note['id']) : '';
        $webUrl = $mrWebUrl !== '' && $noteId !== '' && ctype_digit($noteId)
            ? rtrim($mrWebUrl, '/') . '#note_' . $noteId
            : null;

        $authorId = is_numeric($author['id'] ?? null) ? (int) $author['id'] : 0;
        $authorUsername = is_string($author['username'] ?? null) ? trim($author['username']) : '';
        $avatarUrl = $this->resolveAuthorAvatarUrl(
            is_string($author['avatar_url'] ?? null) ? $author['avatar_url'] : null,
            $authorId,
            $authorUsername,
            $mrWebUrl,
        );

        return [
            'id' => $noteId,
            'web_url' => $webUrl,
            'body' => is_string($note['body'] ?? null) ? $note['body'] : '',
            'created_at' => is_string($note['created_at'] ?? null) ? $note['created_at'] : '',
            'updated_at' => is_string($note['updated_at'] ?? null) ? $note['updated_at'] : '',
            'resolvable' => ($note['resolvable'] ?? false) === true,
            'resolved' => ($note['resolved'] ?? false) === true,
            'author' => [
                'id' => $authorId,
                'name' => is_string($author['name'] ?? null) ? $author['name'] : 'Reviewer',
                'username' => $authorUsername,
                'avatar_url' => $avatarUrl,
            ],
        ];
    }

    private function resolveAuthorAvatarUrl(
        null|string $rawAvatarUrl,
        int $authorId,
        string $authorUsername,
        string $mrWebUrl,
    ): null|string {
        $candidate = $rawAvatarUrl !== null ? trim($rawAvatarUrl) : '';

        if ($candidate === '' && $this->connection !== null) {
            $cacheKey = $authorId > 0
                ? 'id:' . $authorId
                : ($authorUsername !== '' ? 'u:' . strtolower($authorUsername) : '');
            if ($cacheKey !== '') {
                if (!array_key_exists($cacheKey, $this->userAvatarCache)) {
                    $dbAvatar = null;
                    if ($authorId > 0) {
                        $val = $this->connection->fetchOne(
                            'SELECT avatar_url FROM users WHERE id = ?',
                            [$authorId],
                        );
                        if (is_string($val) && trim($val) !== '') {
                            $dbAvatar = trim($val);
                        }
                    }
                    if ($dbAvatar === null && $authorUsername !== '') {
                        $val = $this->connection->fetchOne(
                            'SELECT avatar_url FROM users WHERE LOWER(username) = ?',
                            [strtolower($authorUsername)],
                        );
                        if (is_string($val) && trim($val) !== '') {
                            $dbAvatar = trim($val);
                        }
                    }
                    $this->userAvatarCache[$cacheKey] = $dbAvatar;
                }
                $candidate = $this->userAvatarCache[$cacheKey] ?? '';
            }
        }

        if ($candidate === '') {
            return null;
        }

        if (str_starts_with($candidate, '/') && !str_starts_with($candidate, '//') && $mrWebUrl !== '') {
            $parts = parse_url($mrWebUrl);
            if (is_array($parts) && is_string($parts['scheme'] ?? null) && is_string($parts['host'] ?? null)) {
                $port = array_key_exists('port', $parts) ? ':' . (string) $parts['port'] : '';

                return sprintf('%s://%s%s%s', $parts['scheme'], $parts['host'], $port, $candidate);
            }
        }

        return $candidate;
    }

    /**
     * @param array{status: int, body: string, seconds: float} $probe
     */
    private function errorResponseForProbe(
        array $probe,
        int $now,
        string $fallback,
        null|string $redactToken = null,
    ): null|JsonResponse {
        $status = $probe['status'];
        if ($status >= 200 && $status < 300) {
            return null;
        }

        $classified = GitLabConnectivityClassifier::classifyResponse($status, $probe['body'], $redactToken);
        if ($classified['vpn_down']) {
            $exc = $status === 0
                ? GitLabException::transportError($classified['error'] ?? $fallback)
                : GitLabException::httpError($status, $classified['error'] ?? $fallback);
            $this->healthService->reportFailure($exc, $now, 'discussions');

            return new JsonResponse([
                'ok' => false,
                'vpn_down' => true,
                'auth_error' => false,
                'status_code' => $status,
                'error' => $classified['error'] ?? $fallback,
            ], 503);
        }

        if ($classified['auth_error']) {
            $detail = $classified['upstream_detail'];
            $message = $detail !== null
                ? sprintf('GitLab rejected request (HTTP %d): %s', $status, $detail)
                : sprintf('GitLab token rejected (HTTP %d). Check your personal PAT scopes in Settings.', $status);

            return new JsonResponse([
                'ok' => false,
                'vpn_down' => false,
                'auth_error' => true,
                'status_code' => $status,
                'error_code' => $classified['error_code'],
                'required_scope' => $classified['required_scope'],
                'error' => $message,
            ], $status);
        }

        return new JsonResponse([
            'ok' => false,
            'vpn_down' => false,
            'auth_error' => false,
            'status_code' => $status,
            'error_code' => $classified['error_code'],
            'error' => $classified['error'] ?? $fallback,
        ], $status >= 400 && $status <= 499 ? $status : 502);
    }

    private function missingPatResponse(): JsonResponse
    {
        return new JsonResponse([
            'ok' => false,
            'auth_error' => true,
            'vpn_down' => false,
            'error' => 'Personal GitLab PAT required. Add your personal PAT in Settings → GitLab & Auth.',
        ], 401);
    }

    /**
     * @return null|array<string, mixed>
     */
    private function decodeJson(Request $request): null|array
    {
        $content = trim($request->getContent());
        if ($content === '') {
            return [];
        }
        $decoded = json_decode($content, true);
        if (!is_array($decoded)) {
            return null;
        }
        /** @var array<string, mixed> $decoded */

        return $decoded;
    }

    /**
     * @param array<string, mixed> $position
     */
    private function hasPositionLine(array $position): bool
    {
        return ($position['new_line'] ?? null) !== null || ($position['old_line'] ?? null) !== null;
    }
}
