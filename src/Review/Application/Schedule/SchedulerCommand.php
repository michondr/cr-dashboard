<?php

declare(strict_types=1);

namespace App\Review\Application\Schedule;

use Symfony\Component\Console\Attribute\AsCommand;
use Symfony\Component\Console\Command\Command;
use Symfony\Component\Console\Input\InputInterface;
use Symfony\Component\Console\Input\InputOption;
use Symfony\Component\Console\Output\OutputInterface;
use Throwable;

use function sleep;
use function sprintf;
use function time;

/**
 * Live DB-backed cron scheduler loop (managed by supervisord). Evaluates
 * `cron_schedules` every 30s so edits in Settings take effect immediately
 * without restarting containers.
 */
#[AsCommand(
    name: 'app:scheduler',
    description: 'Evaluate DB-backed cron schedules live and run due jobs.',
)]
final class SchedulerCommand extends Command
{
    private const TICK_SLEEP_SECONDS = 30;

    private bool $running = true;

    public function __construct(private readonly CronScheduler $scheduler)
    {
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

            sleep(self::TICK_SLEEP_SECONDS);
        }

        return Command::SUCCESS;
    }
}
