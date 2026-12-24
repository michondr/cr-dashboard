<?php

declare(strict_types=1);

namespace App\Review\Infrastructure\Git;

use RuntimeException;

use function array_merge;
use function fclose;
use function feof;
use function fread;
use function getenv;
use function is_array;
use function is_resource;
use function is_string;
use function microtime;
use function proc_close;
use function proc_get_status;
use function proc_open;
use function proc_terminate;
use function stream_select;
use function stream_set_blocking;

final class ProcessGitCommandRunner implements GitCommandRunnerInterface
{
    public function run(
        array $args,
        null|string $cwd = null,
        array $env = [],
        int $timeoutSeconds = 60,
    ): GitCommandResult {
        $command = array_merge(['git'], $args);
        $descriptors = [
            0 => ['pipe', 'r'],
            1 => ['pipe', 'w'],
            2 => ['pipe', 'w'],
        ];

        $baseEnv = getenv();
        $mergedEnv = is_array($baseEnv) ? $baseEnv : [];
        foreach ($env as $key => $value) {
            $mergedEnv[$key] = $value;
        }
        $mergedEnv['GIT_TERMINAL_PROMPT'] = '0';

        $process = @proc_open($command, $descriptors, $pipes, $cwd, $mergedEnv);
        if (!is_resource($process)) {
            throw new RuntimeException('Failed to start git subprocess.');
        }

        fclose($pipes[0]);
        stream_set_blocking($pipes[1], false);
        stream_set_blocking($pipes[2], false);

        $stdout = '';
        $stderr = '';
        $deadline = microtime(true) + $timeoutSeconds;
        $timedOut = false;

        while (true) {
            $read = [];
            if (!feof($pipes[1])) {
                $read[] = $pipes[1];
            }
            if (!feof($pipes[2])) {
                $read[] = $pipes[2];
            }
            if ($read === []) {
                break;
            }

            $remaining = $deadline - microtime(true);
            if ($remaining <= 0.0) {
                $timedOut = true;
                proc_terminate($process);
                break;
            }

            $sec = (int) $remaining;
            $usec = (int) (($remaining - $sec) * 1_000_000);
            $write = null;
            $except = null;
            $changed = @stream_select($read, $write, $except, $sec, $usec);
            if ($changed === false) {
                break;
            }
            foreach ($read as $stream) {
                $chunk = fread($stream, 65536);
                if (is_string($chunk) && $chunk !== '') {
                    if ($stream === $pipes[1]) {
                        $stdout .= $chunk;
                    } else {
                        $stderr .= $chunk;
                    }
                }
            }

            $status = proc_get_status($process);
            if (!$status['running']) {
                $tailOut = fread($pipes[1], 1_048_576);
                if (is_string($tailOut)) {
                    $stdout .= $tailOut;
                }
                $tailErr = fread($pipes[2], 1_048_576);
                if (is_string($tailErr)) {
                    $stderr .= $tailErr;
                }
                break;
            }
        }

        fclose($pipes[1]);
        fclose($pipes[2]);
        $exitCode = proc_close($process);

        if ($timedOut) {
            return new GitCommandResult(124, $stdout, 'Git command timed out.');
        }

        return new GitCommandResult($exitCode, $stdout, $stderr);
    }
}
