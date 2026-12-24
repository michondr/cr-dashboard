<?php

declare(strict_types=1);

namespace App\Review\Application\Schedule;

use App\Shared\Infrastructure\Persistence\PostgresNotificationListener;
use Symfony\Component\Console\Attribute\AsCommand;
use Symfony\Component\Console\Command\Command;
use Symfony\Component\Console\Input\InputInterface;
use Symfony\Component\Console\Input\InputOption;
use Symfony\Component\Console\Output\OutputInterface;
use Throwable;

use function sleep;
use function sprintf;
use function time;
use function usleep;

/**
 * Live DB-backed cron scheduler loop (managed by supervisord). Listens on
 * PostgreSQL `NOTIFY cr_cron_schedules` so schedule edits in Settings wake
 * the scheduler immediately (~0ms), with a 15-second fallback wait so minute
 * boundaries and health recovery are always evaluated promptly.
 */
#[AsCommand(
    name: 'app:scheduler',
    description: 'Evaluate DB-backed cron schedules live and run due jobs.',
)]
final class SchedulerCommand extends Command
{
    private const LISTEN_TIMEOUT_MS = 15_000;
    private const FALLBACK_SLEEP_SECONDS = 15;
    private const RECONNECT_BACKOFF_MICROSECONDS = 500_000;

    private bool $running = true;

    public function __construct(
        private readonly CronScheduler $scheduler,
        private readonly null|PostgresNotificationListener $listener = null,
    ) {
        parent::__construct();
    }

    protected function configure(): void
    {
        $this->addOption(
            'once',
            null,
            InputOption::VALUE_NONE,
            'Evaluate schedules once and exit (useful for tests or external cron).',
        );
    }

    protected function execute(InputInterface $input, OutputInterface $output): int
    {
        $once = (bool) $input->getOption('once');
        $useListen = !$once && $this->listener !== null && $this->listener->isSupported();
        if ($useListen) {
            $this->listener->listen(PostgresNotificationListener::CHANNEL_CRON_SCHEDULES);
            $output->writeln('[scheduler] started with PostgreSQL LISTEN/NOTIFY (cr_cron_schedules)');
        }

        while ($this->running) {
            try {
                foreach ($this->scheduler->tick(time()) as $outcome) {
                    $output->writeln(sprintf(
                        '[%s] %s%s',
                        $outcome['job_key'],
                        $outcome['status'],
                        $outcome['error'] !== null ? ': ' . $outcome['error'] : '',
                    ));
                }
            } catch (Throwable $e) {
                $output->writeln('scheduler tick failed: ' . $e->getMessage());
            }

            if ($once) {
                break;
            }

            if ($useListen && $this->listener !== null) {
                $started = time();
                $note = $this->listener->wait(self::LISTEN_TIMEOUT_MS);
                if ($note === null && (time() - $started) < 1) {
                    usleep(self::RECONNECT_BACKOFF_MICROSECONDS);
                }
            } else {
                sleep(self::FALLBACK_SLEEP_SECONDS);
            }
        }

        $this->listener?->close();

        return Command::SUCCESS;
    }
}
