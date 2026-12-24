<?php

declare(strict_types=1);

namespace App\Shared\Infrastructure\Persistence;

use App\Config\AppConfig;
use Doctrine\DBAL\Tools\DsnParser;
use InvalidArgumentException;
use PDO;
use Pdo\Pgsql;
use PDOException;

use function array_key_exists;
use function array_keys;
use function is_array;
use function is_int;
use function is_numeric;
use function is_string;
use function max;
use function preg_match;
use function sprintf;

/**
 * Dedicated PostgreSQL `LISTEN / NOTIFY` connection using PHP 8.5's native
 * {@see Pdo\Pgsql::getNotify()} socket wait. Keeps its own non-transactional
 * connection separate from the Doctrine DBAL working connection and reconnects
 * automatically (re-issuing all registered `LISTEN` statements) if PostgreSQL
 * restarts or drops the connection.
 */
final class PostgresNotificationListener
{
    public const CHANNEL_REFRESH_QUEUE = 'cr_refresh_queue';
    public const CHANNEL_CRON_SCHEDULES = 'cr_cron_schedules';

    private null|Pgsql $pdo = null;

    /** @var array<string, true> */
    private array $channels = [];

    public function __construct(private readonly AppConfig $config)
    {
    }

    public function isSupported(): bool
    {
        return $this->parsePostgresParams() !== null;
    }

    public function listen(string $channel): void
    {
        if (preg_match('/^[a-z_][a-z0-9_]*$/', $channel) !== 1) {
            throw new InvalidArgumentException('Invalid PostgreSQL notification channel: ' . $channel);
        }

        $this->channels[$channel] = true;

        $pdo = $this->ensureConnected();
        if ($pdo === null) {
            return;
        }

        try {
            $pdo->exec('LISTEN ' . $channel);
        } catch (PDOException) {
            $this->close();
        }
    }

    /**
     * Blocks up to `$timeoutMs` milliseconds waiting for a PostgreSQL `NOTIFY`
     * on any registered channel. Returns immediately (~0ms) when a notification
     * arrives, coalescing any extra queued notifications already buffered on
     * the socket; returns null on timeout or when unavailable.
     *
     * @return null|array{channel: string, payload: string, pid: int}
     */
    public function wait(int $timeoutMs): null|array
    {
        $pdo = $this->ensureConnected();
        if ($pdo === null) {
            return null;
        }

        $waitMs = max(0, $timeoutMs);

        try {
            $raw = $pdo->getNotify(PDO::FETCH_ASSOC, $waitMs);
            if (!is_array($raw)) {
                return null;
            }

            $first = $this->normalizeNotification($raw);

            // Drain any additional buffered notifications immediately so bursts
            // (e.g. seeding 40 MRs into refresh_queue) trigger one wake pass.
            while (is_array($pdo->getNotify(PDO::FETCH_ASSOC, 0))) {
            }

            return $first;
        } catch (PDOException) {
            $this->close();

            return null;
        }
    }

    public function close(): void
    {
        $this->pdo = null;
    }

    private function ensureConnected(): null|Pgsql
    {
        if ($this->pdo !== null) {
            return $this->pdo;
        }

        $params = $this->parsePostgresParams();
        if ($params === null) {
            return null;
        }

        $dsn = sprintf(
            'pgsql:host=%s;port=%d;dbname=%s',
            $params['host'],
            $params['port'],
            $params['dbname'],
        );

        try {
            $pdo = new Pgsql($dsn, $params['user'], $params['password'], [
                PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION,
            ]);
            foreach (array_keys($this->channels) as $channel) {
                $pdo->exec('LISTEN ' . $channel);
            }
            $this->pdo = $pdo;

            return $pdo;
        } catch (PDOException) {
            $this->pdo = null;

            return null;
        }
    }

    /**
     * @return null|array{host: string, port: int, dbname: string, user: null|string, password: null|string}
     */
    private function parsePostgresParams(): null|array
    {
        $parser = new DsnParser([
            'postgresql' => 'pdo_pgsql',
            'postgres' => 'pdo_pgsql',
            'pgsql' => 'pdo_pgsql',
            'pdo-pgsql' => 'pdo_pgsql',
        ]);

        try {
            $parsed = $parser->parse($this->config->databaseUrl);
        } catch (InvalidArgumentException) {
            return null;
        }

        $driver = array_key_exists('driver', $parsed) ? $parsed['driver'] : null;
        if ($driver !== 'pdo_pgsql') {
            return null;
        }

        $host = array_key_exists('host', $parsed) && is_string($parsed['host']) && $parsed['host'] !== ''
            ? $parsed['host']
            : '127.0.0.1';
        $port = array_key_exists('port', $parsed) && is_int($parsed['port']) && $parsed['port'] > 0
            ? $parsed['port']
            : 5432;
        $dbname = array_key_exists('dbname', $parsed) && is_string($parsed['dbname']) && $parsed['dbname'] !== ''
            ? $parsed['dbname']
            : 'postgres';
        $user = array_key_exists('user', $parsed) && is_string($parsed['user']) ? $parsed['user'] : null;
        $password = array_key_exists('password', $parsed) && is_string($parsed['password'])
            ? $parsed['password']
            : null;

        return [
            'host' => $host,
            'port' => $port,
            'dbname' => $dbname,
            'user' => $user,
            'password' => $password,
        ];
    }

    /**
     * @param array<array-key, mixed> $raw
     *
     * @return array{channel: string, payload: string, pid: int}
     */
    private function normalizeNotification(array $raw): array
    {
        $channel = array_key_exists('message', $raw) && is_string($raw['message']) ? $raw['message'] : '';
        $payload = array_key_exists('payload', $raw) && is_string($raw['payload']) ? $raw['payload'] : '';
        $pidRaw = $raw['pid'] ?? 0;
        $pid = is_int($pidRaw) ? $pidRaw : (is_numeric($pidRaw) ? (int) $pidRaw : 0);

        return [
            'channel' => $channel,
            'payload' => $payload,
            'pid' => $pid,
        ];
    }
}
