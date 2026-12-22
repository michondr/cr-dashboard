<?php

declare(strict_types=1);

namespace App\Tests\Unit;

use App\Review\Infrastructure\Mercure\ApiCallActivityPublisher;
use App\Tests\Support\FakeHub;
use PHPUnit\Framework\TestCase;
use RuntimeException;
use Symfony\Component\Mercure\HubInterface;
use Symfony\Component\Mercure\Jwt\StaticTokenProvider;
use Symfony\Component\Mercure\Jwt\TokenFactoryInterface;
use Symfony\Component\Mercure\Jwt\TokenProviderInterface;
use Symfony\Component\Mercure\Update;

final class ApiCallActivityPublisherTest extends TestCase
{
    public function testCoalescesBurstPerServiceWhileAllowingIndependentGitLabAndTogglShots(): void
    {
        $hub = new FakeHub();
        $publisher = new ApiCallActivityPublisher($hub, 0.30);

        // Initial GitLab call publishes immediately.
        $publisher->recordCall(ApiCallActivityPublisher::SERVICE_GITLAB, 'GET', 100.0);
        // Rapid burst within 300ms is coalesced.
        $publisher->recordCall(ApiCallActivityPublisher::SERVICE_GITLAB, 'GET', 100.1);
        $publisher->recordCall(ApiCallActivityPublisher::SERVICE_GITLAB, 'GET', 100.25);

        // Simultaneous Toggl call is completely independent and publishes immediately!
        $publisher->recordCall(ApiCallActivityPublisher::SERVICE_TOGGL, 'POST', 100.12);
        // Rapid Toggl burst within 300ms is coalesced.
        $publisher->recordCall(ApiCallActivityPublisher::SERVICE_TOGGL, 'POST', 100.20);

        // After 300ms window, both services publish again.
        $publisher->recordCall(ApiCallActivityPublisher::SERVICE_GITLAB, 'POST', 100.35);
        $publisher->recordCall(ApiCallActivityPublisher::SERVICE_TOGGL, 'GET', 100.45);

        self::assertCount(4, $hub->published);
        self::assertSame('system', $hub->published[0]['topic']);
        self::assertSame('api_call', $hub->published[0]['data']['type']);
        self::assertSame('gitlab', $hub->published[0]['data']['service']);

        self::assertSame('system', $hub->published[1]['topic']);
        self::assertSame('api_call', $hub->published[1]['data']['type']);
        self::assertSame('toggl', $hub->published[1]['data']['service']);

        self::assertSame('gitlab', $hub->published[2]['data']['service']);
        self::assertSame('toggl', $hub->published[3]['data']['service']);
    }

    public function testSwallowsHubFailureSilently(): void
    {
        $failingHub = new class () implements HubInterface {
            public function getUrl(): string
            {
                return 'http://127.0.0.1:3000/.well-known/mercure';
            }

            public function getPublicUrl(): string
            {
                return 'http://127.0.0.1:3000/.well-known/mercure';
            }

            public function getProvider(): TokenProviderInterface
            {
                return new StaticTokenProvider('token');
            }

            public function getFactory(): null|TokenFactoryInterface
            {
                return null;
            }

            public function publish(Update $update): string
            {
                throw new RuntimeException('Mercure unavailable');
            }
        };

        $publisher = new ApiCallActivityPublisher($failingHub, 0.30);
        $publisher->recordCall(ApiCallActivityPublisher::SERVICE_GITLAB, 'GET', 100.0);

        $this->addToAssertionCount(1);
    }
}
