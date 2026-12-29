<?php

declare(strict_types=1);

namespace App\Controller;

use App\ReadModel\DatasetRepository;
use App\Review\Infrastructure\GitLab\GitLabClientInterface;
use App\Review\Infrastructure\GitLab\GitLabConnectivityClassifier;
use App\Review\Infrastructure\GitLab\GitLabHealthService;
use Symfony\Component\HttpFoundation\JsonResponse;
use Symfony\Component\HttpFoundation\Response;
use Symfony\Component\Routing\Attribute\Route;
use Throwable;

use function array_key_exists;
use function in_array;
use function is_string;
use function pathinfo;
use function preg_match;
use function preg_replace;
use function rawurlencode;
use function sprintf;
use function str_contains;
use function str_starts_with;
use function strlen;
use function strtolower;
use function substr;
use function time;
use function trim;

use const PATHINFO_EXTENSION;

/**
 * Authenticated proxy for project-scoped GitLab Markdown uploads referenced by
 * MR descriptions and discussion notes (`/uploads/<secret>/<filename>`).
 *
 * Private GitLab instances redirect unauthenticated browser `<img>` fetches to
 * `/users/sign_in`. This endpoint fetches the file server-side via GitLab's
 * Project Uploads API using the configured token, verifies safe raster image
 * magic bytes before serving inline, and sandboxes any non-raster/SVG file as
 * an attachment to prevent stored XSS.
 */
final class ProjectUploadController
{
    public function __construct(
        private readonly DatasetRepository $datasetRepository,
        private readonly GitLabClientInterface $gitlabClient,
        private readonly GitLabHealthService $healthService,
    ) {
    }

    public static function detectSafeRasterMime(string $bytes, string $filename): null|string
    {
        $ext = strtolower(pathinfo($filename, PATHINFO_EXTENSION));

        return match ($ext) {
            'png' => str_starts_with($bytes, "\x89PNG\r\n\x1A\n") ? 'image/png' : null,
            'jpg', 'jpeg' => str_starts_with($bytes, "\xFF\xD8\xFF") ? 'image/jpeg' : null,
            'gif' => (str_starts_with($bytes, 'GIF87a') || str_starts_with($bytes, 'GIF89a')) ? 'image/gif' : null,
            'webp' => (strlen($bytes) >= 12 && substr($bytes, 0, 4) === 'RIFF' && substr($bytes, 8, 4) === 'WEBP')
                ? 'image/webp'
                : null,
            'avif' => (
                strlen($bytes) >= 12
                && substr($bytes, 4, 4) === 'ftyp'
                && in_array(substr($bytes, 8, 4), ['avif', 'avis'], true)
            ) ? 'image/avif' : null,
            default => null,
        };
    }

    #[Route(
        '/api/projects/{projectId}/uploads/{secret}/{filename}',
        name: 'api_project_upload',
        methods: ['GET'],
        requirements: ['projectId' => '\d+', 'secret' => '[^/]+', 'filename' => '.+'],
    )]
    public function download(int $projectId, string $secret, string $filename): Response
    {
        if (preg_match('/^[a-fA-F0-9]{16,64}$/', $secret) !== 1) {
            return new JsonResponse(['error' => 'Invalid upload secret format.'], 400);
        }

        if (
            $filename === ''
            || strlen($filename) > 255
            || str_contains($filename, '..')
            || preg_match('/[\x00-\x1F\x7F\/\\\\]/', $filename) === 1
        ) {
            return new JsonResponse(['error' => 'Invalid upload filename.'], 400);
        }

        $projects = $this->datasetRepository->projectInfos();
        if (!array_key_exists($projectId, $projects)) {
            return new JsonResponse(['error' => 'Project not found.'], 404);
        }

        $now = time();
        $path = 'projects/' . $projectId . '/uploads/' . $secret . '/' . rawurlencode($filename);

        try {
            $resp = $this->gitlabClient->rawGet($path);
        } catch (Throwable $e) {
            $classified = GitLabConnectivityClassifier::classifyThrowable($e);
            if ($classified['vpn_down']) {
                $this->healthService->reportFailure($e, $now, 'project_upload');

                return new JsonResponse([
                    'ok' => false,
                    'vpn_down' => true,
                    'error' => $classified['error'] ?? 'GitLab unreachable while loading upload.',
                ], 503);
            }

            return new JsonResponse(['error' => 'Failed to load project upload.'], 502);
        }

        $status = $resp['status'];
        if ($status < 200 || $status >= 300) {
            $classified = GitLabConnectivityClassifier::classifyResponse($status, $resp['body']);
            if ($classified['vpn_down']) {
                return new JsonResponse([
                    'ok' => false,
                    'vpn_down' => true,
                    'error' => $classified['error'] ?? 'GitLab unreachable while loading upload.',
                ], 503);
            }

            $httpStatus = $status === 404 ? 404 : ($status >= 400 && $status <= 499 ? $status : 502);

            return new JsonResponse([
                'ok' => false,
                'vpn_down' => false,
                'error' => $status === 404
                    ? 'Upload not found on GitLab.'
                    : ($classified['error'] ?? sprintf('GitLab returned HTTP %d.', $status)),
            ], $httpStatus);
        }

        $bytes = $resp['body'];
        $safeRasterMime = self::detectSafeRasterMime($bytes, $filename);
        if ($safeRasterMime !== null) {
            return new Response($bytes, 200, [
                'Content-Type' => $safeRasterMime,
                'X-Content-Type-Options' => 'nosniff',
                'Cache-Control' => 'private, max-age=3600',
                'Content-Disposition' => 'inline',
            ]);
        }

        $safeDownloadName = preg_replace('/[^a-zA-Z0-9._-]/', '_', trim($filename));
        if (!is_string($safeDownloadName) || $safeDownloadName === '') {
            $safeDownloadName = 'attachment';
        }

        return new Response($bytes, 200, [
            'Content-Type' => 'application/octet-stream',
            'X-Content-Type-Options' => 'nosniff',
            'Content-Security-Policy' => 'sandbox',
            'Cache-Control' => 'private, max-age=3600',
            'Content-Disposition' => sprintf('attachment; filename="%s"', $safeDownloadName),
        ]);
    }
}
