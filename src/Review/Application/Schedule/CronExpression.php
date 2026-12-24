<?php

declare(strict_types=1);

namespace App\Review\Application\Schedule;

use DateTimeImmutable;
use DateTimeZone;
use InvalidArgumentException;

use function array_map;
use function array_slice;
use function array_unique;
use function array_values;
use function count;
use function ctype_digit;
use function explode;
use function implode;
use function in_array;
use function preg_split;
use function sort;
use function sprintf;
use function str_contains;
use function str_pad;
use function str_starts_with;
use function substr;
use function trim;

use const STR_PAD_LEFT;

/**
 * Pure 5-field POSIX cron parser, validator, due-evaluator, next-run calculator
 * and crontab.guru-style human-readable English formatter (UTC).
 */
final class CronExpression
{
    private const MONTHS = [
        1 => 'January',
        2 => 'February',
        3 => 'March',
        4 => 'April',
        5 => 'May',
        6 => 'June',
        7 => 'July',
        8 => 'August',
        9 => 'September',
        10 => 'October',
        11 => 'November',
        12 => 'December',
    ];

    private const DAYS = [
        0 => 'Sunday',
        1 => 'Monday',
        2 => 'Tuesday',
        3 => 'Wednesday',
        4 => 'Thursday',
        5 => 'Friday',
        6 => 'Saturday',
        7 => 'Sunday',
    ];

    /**
     * @param list<int> $minutes
     * @param list<int> $hours
     * @param list<int> $daysOfMonth
     * @param list<int> $months
     * @param list<int> $daysOfWeek
     */
    private function __construct(
        private readonly string $raw,
        private readonly string $minField,
        private readonly string $hourField,
        private readonly string $domField,
        private readonly string $monField,
        private readonly string $dowField,
        private readonly array $minutes,
        private readonly array $hours,
        private readonly array $daysOfMonth,
        private readonly array $months,
        private readonly array $daysOfWeek,
    ) {
    }

    public static function parse(string $expression): self
    {
        $trimmed = trim($expression);
        $fields = preg_split('/\s+/', $trimmed);
        if ($fields === false || count($fields) !== 5) {
            throw new InvalidArgumentException(
                'Expected 5 space-separated cron fields: minute hour day-of-month month day-of-week.',
            );
        }

        [$minF, $hourF, $domF, $monF, $dowF] = $fields;
        $minutes = self::parseField($minF, 0, 59, 'minute');
        $hours = self::parseField($hourF, 0, 23, 'hour');
        $daysOfMonth = self::parseField($domF, 1, 31, 'day-of-month');
        $months = self::parseField($monF, 1, 12, 'month');
        $rawDows = self::parseField($dowF, 0, 7, 'day-of-week');
        $daysOfWeek = array_values(array_unique(array_map(
            static fn (int $d): int => $d % 7,
            $rawDows,
        )));
        sort($daysOfWeek);

        return new self(
            $trimmed,
            $minF,
            $hourF,
            $domF,
            $monF,
            $dowF,
            $minutes,
            $hours,
            $daysOfMonth,
            $months,
            $daysOfWeek,
        );
    }

    public static function isValid(string $expression): bool
    {
        try {
            self::parse($expression);

            return true;
        } catch (InvalidArgumentException) {
            return false;
        }
    }

    /**
     * @return list<int>
     */
    private static function parseField(string $raw, int $min, int $max, string $label): array
    {
        if ($raw === '') {
            throw new InvalidArgumentException(sprintf('Empty %s cron field.', $label));
        }

        $values = [];
        foreach (explode(',', $raw) as $part) {
            if ($part === '') {
                throw new InvalidArgumentException(sprintf('Invalid %s cron field "%s".', $label, $raw));
            }
            $slashParts = explode('/', $part);
            if (count($slashParts) > 2) {
                throw new InvalidArgumentException(sprintf('Invalid step syntax in %s field "%s".', $label, $part));
            }

            $rangePart = $slashParts[0];
            $step = 1;
            if (count($slashParts) === 2) {
                if (!ctype_digit($slashParts[1]) || (int) $slashParts[1] < 1) {
                    throw new InvalidArgumentException(sprintf('Invalid step in %s field "%s".', $label, $part));
                }
                $step = (int) $slashParts[1];
            }

            if ($rangePart === '*') {
                $start = $min;
                $end = $max;
            } elseif (str_contains($rangePart, '-')) {
                $bounds = explode('-', $rangePart);
                if (count($bounds) !== 2 || !ctype_digit($bounds[0]) || !ctype_digit($bounds[1])) {
                    throw new InvalidArgumentException(sprintf('Invalid range in %s field "%s".', $label, $part));
                }
                $start = (int) $bounds[0];
                $end = (int) $bounds[1];
                if ($start < $min || $end > $max || $start > $end) {
                    throw new InvalidArgumentException(sprintf('Range out of bounds in %s field "%s".', $label, $part));
                }
            } else {
                if (!ctype_digit($rangePart)) {
                    throw new InvalidArgumentException(sprintf('Invalid value in %s field "%s".', $label, $part));
                }
                $val = (int) $rangePart;
                if ($val < $min || $val > $max) {
                    throw new InvalidArgumentException(sprintf('Value out of bounds in %s field "%s".', $label, $part));
                }
                $start = $val;
                $end = count($slashParts) === 2 ? $max : $val;
            }

            for ($v = $start; $v <= $end; $v += $step) {
                $values[] = $v;
            }
        }

        $unique = array_values(array_unique($values));
        sort($unique);

        return $unique;
    }

    private static function pad2(int $value): string
    {
        return str_pad((string) $value, 2, '0', STR_PAD_LEFT);
    }

    public function expression(): string
    {
        return $this->raw;
    }

    public function isDue(DateTimeImmutable $at): bool
    {
        $utc = $at->setTimezone(new DateTimeZone('UTC'));
        $minute = (int) $utc->format('i');
        $hour = (int) $utc->format('G');
        $dom = (int) $utc->format('j');
        $month = (int) $utc->format('n');
        $dow = (int) $utc->format('w');

        if (!in_array($month, $this->months, true)) {
            return false;
        }
        if (!in_array($hour, $this->hours, true)) {
            return false;
        }
        if (!in_array($minute, $this->minutes, true)) {
            return false;
        }

        $hasDom = $this->domField !== '*';
        $hasDow = $this->dowField !== '*';
        if ($hasDom && $hasDow) {
            return in_array($dom, $this->daysOfMonth, true) || in_array($dow, $this->daysOfWeek, true);
        }
        if ($hasDom) {
            return in_array($dom, $this->daysOfMonth, true);
        }
        if ($hasDow) {
            return in_array($dow, $this->daysOfWeek, true);
        }

        return true;
    }

    public function nextRunEpoch(int $afterEpoch): null|int
    {
        // Start on the next whole UTC minute strictly after $afterEpoch.
        $candidate = ($afterEpoch - ($afterEpoch % 60)) + 60;
        $utc = new DateTimeZone('UTC');

        // Scan up to 366 days of minutes; jump whole days when month/day does not match.
        $limit = $candidate + (366 * 86400);
        while ($candidate <= $limit) {
            $dt = (new DateTimeImmutable('@' . $candidate))->setTimezone($utc);
            $month = (int) $dt->format('n');
            $dom = (int) $dt->format('j');
            $dow = (int) $dt->format('w');

            if (!in_array($month, $this->months, true) || !$this->dayMatches($dom, $dow)) {
                $nextDay = $dt->setTime(0, 0)->modify('+1 day');
                $candidate = $nextDay->getTimestamp();
                continue;
            }

            $hour = (int) $dt->format('G');
            if (!in_array($hour, $this->hours, true)) {
                $nextHour = $dt->setTime($hour, 0)->modify('+1 hour');
                $candidate = $nextHour->getTimestamp();
                continue;
            }

            $minute = (int) $dt->format('i');
            if (in_array($minute, $this->minutes, true)) {
                return $candidate;
            }

            $candidate += 60;
        }

        return null;
    }

    public function describe(): string
    {
        $timePart = $this->describeTime();
        $clauses = [$timePart];

        if ($this->domField !== '*') {
            if (str_starts_with($this->domField, '*/')) {
                $clauses[] = 'every ' . substr($this->domField, 2) . ' days';
            } else {
                $clauses[] = 'on day-of-month ' . $this->describeList($this->daysOfMonth);
            }
        }

        if ($this->dowField !== '*') {
            if ($this->dowField === '1-5') {
                $clauses[] = 'Monday through Friday';
            } elseif (in_array($this->dowField, ['0,6', '6,0', '6,7'], true)) {
                $clauses[] = 'on weekends';
            } elseif (str_contains($this->dowField, '-') && !str_contains($this->dowField, ',')) {
                [$ds, $de] = explode('-', $this->dowField, 2);
                $startDay = self::DAYS[(int) $ds] ?? $ds;
                $endDay = self::DAYS[(int) $de] ?? $de;
                $clauses[] = sprintf('on %s through %s', $startDay, $endDay);
            } else {
                $clauses[] = 'on ' . $this->describeList(
                    $this->daysOfWeek,
                    static fn (int $d): string => self::DAYS[$d] ?? (string) $d,
                );
            }
        } elseif ($this->domField === '*' && $this->monField === '*') {
            $clauses[] = 'every day';
        }

        if ($this->monField !== '*') {
            $clauses[] = 'in ' . $this->describeList(
                $this->months,
                static fn (int $m): string => self::MONTHS[$m] ?? (string) $m,
            );
        }

        return implode(', ', $clauses) . ' (UTC)';
    }

    private function dayMatches(int $dom, int $dow): bool
    {
        $hasDom = $this->domField !== '*';
        $hasDow = $this->dowField !== '*';
        if ($hasDom && $hasDow) {
            return in_array($dom, $this->daysOfMonth, true) || in_array($dow, $this->daysOfWeek, true);
        }
        if ($hasDom) {
            return in_array($dom, $this->daysOfMonth, true);
        }
        if ($hasDow) {
            return in_array($dow, $this->daysOfWeek, true);
        }

        return true;
    }

    private function describeTime(): string
    {
        if ($this->minField === '*' && $this->hourField === '*') {
            return 'Every minute';
        }
        if (str_starts_with($this->minField, '*/') && $this->hourField === '*') {
            return 'Every ' . substr($this->minField, 2) . ' minutes';
        }
        if ($this->minField === '0' && str_starts_with($this->hourField, '*/')) {
            return 'Every ' . substr($this->hourField, 2) . ' hours';
        }
        if (count($this->minutes) === 1 && count($this->hours) === 1) {
            return sprintf('At %s:%s', self::pad2($this->hours[0]), self::pad2($this->minutes[0]));
        }
        if (count($this->minutes) === 1 && $this->hourField === '*') {
            return sprintf('At minute %d past every hour', $this->minutes[0]);
        }

        $mText = $this->minField === '*' ? 'every minute' : 'minute ' . $this->describeList($this->minutes);
        $hText = $this->hourField === '*'
            ? 'every hour'
            : 'hour ' . $this->describeList($this->hours, static fn (int $h): string => self::pad2($h));

        return sprintf('At %s past %s', $mText, $hText);
    }

    /**
     * @param list<int> $items
     * @param null|callable(int): string $formatter
     */
    private function describeList(array $items, null|callable $formatter = null): string
    {
        $formatted = [];
        foreach ($items as $item) {
            $formatted[] = $formatter !== null ? $formatter($item) : (string) $item;
        }
        $count = count($formatted);
        if ($count === 0) {
            return '';
        }
        if ($count === 1) {
            return $formatted[0];
        }
        if ($count === 2) {
            return $formatted[0] . ' and ' . $formatted[1];
        }

        return implode(', ', array_slice($formatted, 0, -1)) . ', and ' . $formatted[$count - 1];
    }
}
