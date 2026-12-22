<?php

declare(strict_types=1);

namespace App\Review\Infrastructure\Mercure;

use Symfony\Component\Mercure\HubInterface;
use Symfony\Component\Mercure\Update;
use Throwable;

use function array_key_exists;
use function json_encode;
use function microtime;
use function round;

/**
 * Broadcasts lightweight, per-service coalesced `api_call` Mercure events on
 * the `system` topic whenever the backend calls GitLab or Toggl so connected
 * dashboards can animate independent transient "GitLab called" / "Toggl called"
 * shot bubbles without flooding Mercure during sync bursts.
 */
final class ApiCallActivityPublisher
{
    public const SERVICE_GITLAB = 'gitlab';
    public const SERVICE_TOGGL = 'toggl';

    /** @var array<string, float> */
    private array $lastPublishedAt = [];

    public function __construct(
        private readonly null|HubInterface $hub = null,
        private readonly float $throttleSeconds = 0.30,
    ) {
    }

    public function recordCall(string $service, string $operation = '', null|float $now = null): void
    {
        if ($this->hub === null) {
            return;
        }

        $normalized = $service === self::SERVICE_TOGGL ? self::SERVICE_TOGGL : self::SERVICE_GITLAB;
        $clock = $now ?? microtime(true);

        if (
            array_key_exists($normalized, $this->lastPublishedAt)
            && ($clock - $this->lastPublishedAt[$normalized]) < $this->throttleSeconds
        ) {
            return;
        }

        $this->lastPublishedAt[$normalized] = $clock;

        $payload = json_encode([
            'type' => 'api_call',
            'service' => $normalized,
            'operation' => $operation,
            'at' => round($clock, 3),
        ]);
        if ($payload === false) {
            return;
        }

        try {
            $this->hub->publish(new Update('system', $payload));
        } catch (Throwable) {
            // Best-effort UI telemetry; never interfere with GitLab/Toggl API calls.
        }
    }
}
