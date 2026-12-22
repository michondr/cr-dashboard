<?php

declare(strict_types=1);

namespace App\Tests\Unit;

use App\Review\Infrastructure\GitLab\GitLabConnectivityClassifier;
use App\Review\Infrastructure\GitLab\GitLabException;
use PHPUnit\Framework\TestCase;
use RuntimeException;

final class GitLabConnectivityClassifierTest extends TestCase
{
    public function testNetworkTimeoutAnd5xxTriggerVpnDown(): void
    {
        $transport = GitLabConnectivityClassifier::classifyResponse(0, 'Connection timed out');
        self::assertFalse($transport['reachable']);
        self::assertTrue($transport['vpn_down']);
        self::assertFalse($transport['auth_error']);

        foreach ([500, 502, 503, 504] as $status) {
            $res = GitLabConnectivityClassifier::classifyResponse($status, 'Bad Gateway');
            self::assertFalse($res['reachable'], 'HTTP ' . $status);
            self::assertTrue($res['vpn_down'], 'HTTP ' . $status);
            self::assertFalse($res['auth_error'], 'HTTP ' . $status);
        }

        $exTransport = GitLabConnectivityClassifier::classifyThrowable(
            GitLabException::transportError('Could not resolve host: gitlab.internal'),
        );
        self::assertTrue($exTransport['vpn_down']);
        self::assertFalse($exTransport['auth_error']);

        $ex503 = GitLabConnectivityClassifier::classifyThrowable(
            GitLabException::httpError(503, 'GitLab API error 503: Service Unavailable'),
        );
        self::assertTrue($ex503['vpn_down']);
        self::assertFalse($ex503['auth_error']);
    }

    public function test401And403NeverTriggerVpnDown(): void
    {
        foreach ([401, 403] as $status) {
            $res = GitLabConnectivityClassifier::classifyResponse($status, 'Unauthorized');
            self::assertTrue($res['reachable'], 'HTTP ' . $status . ' proves GitLab is reachable');
            self::assertFalse($res['vpn_down'], 'HTTP ' . $status . ' must never trigger VPN-down');
            self::assertTrue($res['auth_error'], 'HTTP ' . $status . ' must be marked auth_error');

            $ex = GitLabConnectivityClassifier::classifyThrowable(
                GitLabException::httpError($status, 'GitLab API error ' . $status . ': Unauthorized'),
            );
            self::assertTrue($ex['reachable']);
            self::assertFalse($ex['vpn_down']);
            self::assertTrue($ex['auth_error']);
        }
    }

    public function test404And200AreReachableAndNotVpnDown(): void
    {
        $notFound = GitLabConnectivityClassifier::classifyResponse(404, 'Not found');
        self::assertTrue($notFound['reachable']);
        self::assertFalse($notFound['vpn_down']);
        self::assertFalse($notFound['auth_error']);

        $ok = GitLabConnectivityClassifier::classifyResponse(200, '{"version":"17.6"}');
        self::assertTrue($ok['reachable']);
        self::assertFalse($ok['vpn_down']);
        self::assertFalse($ok['auth_error']);
        self::assertNull($ok['error']);

        $parsedFromMessage = GitLabConnectivityClassifier::classifyThrowable(
            new RuntimeException('GitLab API error 401 for https://gl/api/v4/version: Unauthorized'),
        );
        self::assertFalse($parsedFromMessage['vpn_down']);
        self::assertTrue($parsedFromMessage['auth_error']);
    }
}
