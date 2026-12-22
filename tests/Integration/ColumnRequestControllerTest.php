<?php

declare(strict_types=1);

namespace App\Tests\Integration;

use App\Config\AppConfig;
use App\Kernel;
use App\Tests\Support\TestAppConfig;
use App\Tests\Support\TestSchema;
use PHPUnit\Framework\TestCase;
use Symfony\Component\HttpFoundation\Request;

use function is_file;
use function json_decode;
use function json_encode;
use function unlink;

final class ColumnRequestControllerTest extends TestCase
{
    private AppConfig $config;

    protected function setUp(): void
    {
        foreach (['var/test.sqlite', 'var/test.sqlite-wal', 'var/test.sqlite-shm'] as $file) {
            if (is_file($file)) {
                unlink($file);
            }
        }

        $this->config = TestAppConfig::create('var/test.sqlite');
        TestSchema::migrate($this->config);
    }

    public function testCrudAndStatusTransitions(): void
    {
        $kernel = new Kernel('test', true);
        $kernel->boot();

        // Initially empty.
        $listReq = Request::create('/api/column-requests', 'GET');
        $listRes = $kernel->handle($listReq);
        $kernel->terminate($listReq, $listRes);
        self::assertSame(200, $listRes->getStatusCode());
        $listData = $this->decode($listRes->getContent());
        self::assertSame(0, $listData['open_count']);
        self::assertSame([], $listData['requests']);

        // Rejects empty column_name with 422.
        $badReq = Request::create(
            '/api/column-requests',
            'POST',
            [],
            [],
            [],
            ['CONTENT_TYPE' => 'application/json'],
            (string) json_encode(['column_name' => '', 'description' => 'Missing title']),
        );
        $badRes = $kernel->handle($badReq);
        $kernel->terminate($badReq, $badRes);
        self::assertSame(422, $badRes->getStatusCode());

        // Create a valid request.
        $createReq = Request::create(
            '/api/column-requests',
            'POST',
            [],
            [],
            [],
            ['CONTENT_TYPE' => 'application/json'],
            (string) json_encode([
                'column_name' => 'Coverage %',
                'description' => 'Show Cobertura coverage % next to Pipeline.',
                'requested_by' => 'Elena Novak',
            ]),
        );
        $createRes = $kernel->handle($createReq);
        $kernel->terminate($createReq, $createRes);
        self::assertSame(201, $createRes->getStatusCode());
        $created = $this->decode($createRes->getContent());
        self::assertSame(1, $created['open_count']);
        self::assertIsArray($created['request']);
        $id = $created['request']['id'];
        self::assertIsInt($id);
        self::assertSame('open', $created['request']['status']);
        self::assertNull($created['request']['resolved_at']);

        // Transition open -> resolved.
        $patchReq = Request::create(
            '/api/column-requests/' . $id,
            'PATCH',
            [],
            [],
            [],
            ['CONTENT_TYPE' => 'application/json'],
            (string) json_encode(['status' => 'resolved']),
        );
        $patchRes = $kernel->handle($patchReq);
        $kernel->terminate($patchReq, $patchRes);
        self::assertSame(200, $patchRes->getStatusCode());
        $patched = $this->decode($patchRes->getContent());
        self::assertSame(0, $patched['open_count']);
        self::assertIsArray($patched['request']);
        self::assertSame('resolved', $patched['request']['status']);
        self::assertIsString($patched['request']['resolved_at']);

        // Invalid status rejected with 422.
        $badPatch = Request::create(
            '/api/column-requests/' . $id,
            'PATCH',
            [],
            [],
            [],
            ['CONTENT_TYPE' => 'application/json'],
            (string) json_encode(['status' => 'bogus']),
        );
        $badPatchRes = $kernel->handle($badPatch);
        $kernel->terminate($badPatch, $badPatchRes);
        self::assertSame(422, $badPatchRes->getStatusCode());

        // Delete removes the record.
        $delReq = Request::create('/api/column-requests/' . $id, 'DELETE');
        $delRes = $kernel->handle($delReq);
        $kernel->terminate($delReq, $delRes);
        self::assertSame(200, $delRes->getStatusCode());

        // Deleting again returns 404.
        $delAgain = Request::create('/api/column-requests/' . $id, 'DELETE');
        $delAgainRes = $kernel->handle($delAgain);
        $kernel->terminate($delAgain, $delAgainRes);
        self::assertSame(404, $delAgainRes->getStatusCode());
    }

    /**
     * @return array<string, mixed>
     */
    private function decode(false|string $content): array
    {
        $decoded = json_decode((string) $content, true);
        self::assertIsArray($decoded);
        /** @var array<string, mixed> $decoded */

        return $decoded;
    }
}
