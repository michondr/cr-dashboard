<?php

declare(strict_types=1);

namespace App\Review\Infrastructure\Coverage;

use SimpleXMLElement;

use function array_key_exists;
use function count;
use function gzdecode;
use function is_array;
use function is_string;
use function libxml_clear_errors;
use function libxml_use_internal_errors;
use function ltrim;
use function max;
use function simplexml_load_string;
use function str_replace;
use function str_starts_with;
use function substr;
use function trim;

/**
 * Parses Cobertura XML coverage reports (plain or gzipped) into per-file line
 * hit maps: `path => ['lines' => [lineNo => hits], 'covered' => int, 'uncovered' => int]`.
 */
final class CoberturaParser
{
    /**
     * @return null|array<string, array{lines: array<int, int>, covered: int, uncovered: int}>
     */
    public static function parse(string $rawContent): null|array
    {
        $xml = $rawContent;
        if (str_starts_with($xml, "\x1f\x8b")) {
            $decoded = @gzdecode($xml);
            if (!is_string($decoded)) {
                return null;
            }
            $xml = $decoded;
        }

        $trimmed = trim($xml);
        if ($trimmed === '') {
            return null;
        }

        $prevInternal = libxml_use_internal_errors(true);
        libxml_clear_errors();

        try {
            $root = simplexml_load_string($trimmed);
            if (!$root instanceof SimpleXMLElement) {
                return null;
            }
            if ($root->getName() !== 'coverage') {
                return null;
            }

            /** @var array<string, array<int, int>> $hitsByFile */
            $hitsByFile = [];

            $classes = $root->xpath('//class');
            if (is_array($classes)) {
                foreach ($classes as $classNode) {
                    $filenameAttr = $classNode['filename'];
                    $filename = self::normalizePath((string) $filenameAttr);
                    if ($filename === '') {
                        continue;
                    }

                    $lineNodes = $classNode->xpath('./lines/line');
                    if (!is_array($lineNodes) || count($lineNodes) === 0) {
                        continue;
                    }

                    if (!array_key_exists($filename, $hitsByFile)) {
                        $hitsByFile[$filename] = [];
                    }

                    foreach ($lineNodes as $lineNode) {
                        $num = (int) (string) $lineNode['number'];
                        if ($num <= 0) {
                            continue;
                        }
                        $hits = max(0, (int) (string) $lineNode['hits']);
                        if (array_key_exists($num, $hitsByFile[$filename])) {
                            $hitsByFile[$filename][$num] = max($hitsByFile[$filename][$num], $hits);
                        } else {
                            $hitsByFile[$filename][$num] = $hits;
                        }
                    }
                }
            }

            $files = [];
            foreach ($hitsByFile as $path => $lineHits) {
                $covered = 0;
                $uncovered = 0;
                foreach ($lineHits as $hits) {
                    if ($hits > 0) {
                        $covered++;
                    } else {
                        $uncovered++;
                    }
                }
                $files[$path] = [
                    'lines' => $lineHits,
                    'covered' => $covered,
                    'uncovered' => $uncovered,
                ];
            }

            return $files;
        } finally {
            libxml_clear_errors();
            libxml_use_internal_errors($prevInternal);
        }
    }

    private static function normalizePath(string $raw): string
    {
        $normalized = str_replace('\\', '/', trim($raw));
        while (str_starts_with($normalized, './')) {
            $normalized = ltrim(substr($normalized, 2), '/');
        }

        return ltrim($normalized, '/');
    }
}
