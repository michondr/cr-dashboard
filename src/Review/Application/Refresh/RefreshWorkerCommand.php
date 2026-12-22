<?php

declare(strict_types=1);

namespace App\Review\Application\Refresh;

use App\Shared\Infrastructure\Persistence\PostgresNotificationListener;
use Symfony\Component\Console\Attribute\AsCommand;
use Symfony\Component\Console\Command\Command;
use Symfony\Component\Console\Input\InputInterface;
use Symfony\Component\Console\Output\OutputInterface;
use Throwable;

use function time;
use function usleep;

/**
 * Long-running worker (a supervisord program, docker/supervisord.conf) that
 * drives per-MR refresh cycles. Uses PostgreSQL `LISTEN / NOTIFY`
 * (`cr_refresh_queue`) for near-0ms wakeups when a refresh is requested or
 * queued, with a 10-second safety fallback wait for stale-lock recovery and
 * PostgreSQL reconnect resilience.
 */
#[AsCommand(
    name: 'app:refresh-worker',
    description: 'Listen for refresh queue notifications and drive per-MR refresh cycles.',
)]
final class RefreshWorkerCommand extends Command
{
    /** Safety fallback wait on the PostgreSQL LISTEN socket when idle. */
    private const LISTEN_TIMEOUT_MS = 10_000;

    /** Fallback sleep when PostgreSQL LISTEN is unavailable (e.g. reconnect backoff). */
    private const FALLBACK_SLEEP_MICROSECONDS = 500_000;

    /** Set false to stop the loop; only ever flipped by tests. */
    private bool $running = true;

    public function __construct(
        private readonly RefreshWorker $worker,
        private readonly null|PostgresNotificationListener $listener = null,
    ) {
        parent::__construct();
    }

    protected function execute(InputInterface $input, OutputInterface $output): int
    {
        $useListen = $this->listener !== null && $this->listener->isSupported();
        if ($useListen) {
            $this->listener->listen(PostgresNotificationListener::CHANNEL_REFRESH_QUEUE);
            $output->writeln('[refresh-worker] started with PostgreSQL LISTEN/NOTIFY (cr_refresh_queue)');
        } else {
            $output->writeln('[refresh-worker] started and polling refresh queue');
        }

        $this->worker->setLogCallback(static function (string $message) use ($output): void {
            $output->writeln($message);
        });

        while ($this->running) {
            // The worker must survive anything a tick throws (transient DB
            // lock, unreachable hub, unexpected GitLab payload): log and keep
            // waiting instead of dying and leaving supervisord in FATAL state.
            try {
                $didWork = $this->worker->tick(time());
            } catch (Throwable $e) {
                $output->writeln('tick failed: ' . $e->getMessage());
                $didWork = false;
            }

            if (!$didWork) {
                if ($useListen && $this->listener !== null) {
                    $started = time();
                    $note = $this->listener->wait(self::LISTEN_TIMEOUT_MS);
                    // Guard against tight spin if PostgreSQL is momentarily restarting.
                    if ($note === null && (time() - $started) < 1) {
                        usleep(self::FALLBACK_SLEEP_MICROSECONDS);
                    }
                } else {
                    usleep(self::FALLBACK_SLEEP_MICROSECONDS);
                }
            }
        }

        $this->listener?->close();

        return Command::SUCCESS;
    }
}
