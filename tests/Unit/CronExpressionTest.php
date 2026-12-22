<?php

declare(strict_types=1);

namespace App\Tests\Unit;

use App\Review\Application\Schedule\CronExpression;
use DateTimeImmutable;
use DateTimeZone;
use InvalidArgumentException;
use PHPUnit\Framework\TestCase;

final class CronExpressionTest extends TestCase
{
    public function testParsesDescribesAndEvaluatesStandardSchedules(): void
    {
        $nightly = CronExpression::parse('0 3 * * *');
        self::assertSame('0 3 * * *', $nightly->expression());
        self::assertSame('At 03:00, every day (UTC)', $nightly->describe());

        $due = new DateTimeImmutable('2026-12-22 03:00:00', new DateTimeZone('UTC'));
        $notDue = new DateTimeImmutable('2026-12-22 03:01:00', new DateTimeZone('UTC'));
        self::assertTrue($nightly->isDue($due));
        self::assertFalse($nightly->isDue($notDue));

        $next = $nightly->nextRunEpoch($due->getTimestamp());
        self::assertSame(
            (new DateTimeImmutable('2026-12-23 03:00:00', new DateTimeZone('UTC')))->getTimestamp(),
            $next,
        );
    }

    public function testWeekdayAndStepExpressions(): void
    {
        $weekdays = CronExpression::parse('33 4 * * 1-5');
        self::assertSame('At 04:33, Monday through Friday (UTC)', $weekdays->describe());

        $tuesday = new DateTimeImmutable('2026-12-22 04:33:00', new DateTimeZone('UTC'));
        $sunday = new DateTimeImmutable('2026-12-27 04:33:00', new DateTimeZone('UTC'));
        self::assertTrue($weekdays->isDue($tuesday));
        self::assertFalse($weekdays->isDue($sunday));

        $step = CronExpression::parse('*/15 * * * *');
        self::assertSame('Every 15 minutes, every day (UTC)', $step->describe());
        self::assertTrue($step->isDue(new DateTimeImmutable('2026-12-22 10:45:00', new DateTimeZone('UTC'))));
        self::assertFalse($step->isDue(new DateTimeImmutable('2026-12-22 10:46:00', new DateTimeZone('UTC'))));
    }

    public function testRejectsInvalidExpressions(): void
    {
        $invalid = [
            '',
            '* * *',
            '* * * * * *',
            '60 3 * * *',
            '0 24 * * *',
            '0 3 32 * *',
            '0 3 * 13 *',
            '0 3 * * 8',
            '*/0 * * * *',
            '5-2 * * * *',
            'abc * * * *',
        ];

        foreach ($invalid as $expr) {
            self::assertFalse(CronExpression::isValid($expr), 'Expected invalid: ' . $expr);
        }

        $this->expectException(InvalidArgumentException::class);
        CronExpression::parse('99 * * * *');
    }
}
