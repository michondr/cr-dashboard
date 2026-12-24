<?php

declare(strict_types=1);

namespace App\Shared\Infrastructure\Persistence;

use Doctrine\DBAL\Connection;

use function is_bool;
use function is_float;
use function is_int;
use function is_string;

/**
 * Typed reads off a DBAL connection. DBAL returns rows as `array<string,
 * mixed>`, and PostgreSQL returns PHP `bool` values for BOOLEAN columns and
 * EXISTS() expressions. This boundary normalizes booleans to 0/1 ints and
 * every row to `array<string, int|float|string|null>` so callers stay on known
 * scalar types instead of `mixed`.
 */
final class DbRows
{
    /**
     * @param array<int<0, max>|string, int|float|string|null> $params
     *
     * @return list<array<string, int|float|string|null>>
     */
    public static function list(Connection $connection, string $sql, array $params = []): array
    {
        $rows = [];
        foreach ($connection->fetchAllAssociative($sql, $params) as $row) {
            $rows[] = self::normalize($row);
        }

        return $rows;
    }

    /**
     * @param array<int<0, max>|string, int|float|string|null> $params
     *
     * @return null|array<string, int|float|string|null>
     */
    public static function first(Connection $connection, string $sql, array $params = []): null|array
    {
        $row = $connection->fetchAssociative($sql, $params);
        if ($row === false) {
            return null;
        }

        return self::normalize($row);
    }

    /**
     * A single scalar column value; booleans are normalized to 0/1 ints.
     *
     * @param list<int|float|string|null> $params
     */
    public static function value(Connection $connection, string $sql, array $params = []): null|int|float|string
    {
        $row = $connection->fetchNumeric($sql, $params);
        if ($row === false) {
            return null;
        }

        $value = $row[0] ?? null;
        if (is_bool($value)) {
            return $value ? 1 : 0;
        }
        if ($value === null || is_int($value) || is_float($value) || is_string($value)) {
            return $value;
        }

        return null;
    }

    /**
     * @param array<string, mixed> $row
     *
     * @return array<string, int|float|string|null>
     */
    private static function normalize(array $row): array
    {
        foreach ($row as $key => $value) {
            if (is_bool($value)) {
                $row[$key] = $value ? 1 : 0;
                continue;
            }
            if (is_int($value) || is_float($value) || is_string($value) || $value === null) {
                continue;
            }

            $row[$key] = null;
        }

        return $row;
    }
}
