<?php

declare(strict_types=1);

namespace App\Tests\Unit;

use App\Review\Infrastructure\Coverage\CoberturaParser;
use PHPUnit\Framework\TestCase;

use function gzencode;

final class CoberturaParserTest extends TestCase
{
    public function testParsesPlainAndGzippedCoberturaXml(): void
    {
        $xml = <<<'XML'
<?xml version="1.0" encoding="UTF-8"?>
<coverage line-rate="0.75">
  <packages>
    <package name="App">
      <classes>
        <class name="ReviewHandler" filename="./src/Service/ReviewHandler.php">
          <lines>
            <line number="20" hits="4"/>
            <line number="21" hits="0"/>
            <line number="22" hits="2"/>
          </lines>
        </class>
        <class name="ReviewHandlerExtra" filename="src/Service/ReviewHandler.php">
          <lines>
            <line number="21" hits="1"/>
            <line number="25" hits="0"/>
          </lines>
        </class>
      </classes>
    </package>
  </packages>
</coverage>
XML;

        $parsed = CoberturaParser::parse($xml);
        self::assertNotNull($parsed);
        self::assertArrayHasKey('src/Service/ReviewHandler.php', $parsed);
        $entry = $parsed['src/Service/ReviewHandler.php'];
        self::assertSame([20 => 4, 21 => 1, 22 => 2, 25 => 0], $entry['lines']);
        self::assertSame(3, $entry['covered']);
        self::assertSame(1, $entry['uncovered']);

        $gz = gzencode($xml);
        self::assertIsString($gz);
        $parsedGz = CoberturaParser::parse($gz);
        self::assertSame($parsed, $parsedGz);
    }

    public function testRejectsInvalidOrNonCoberturaXml(): void
    {
        self::assertNull(CoberturaParser::parse(''));
        self::assertNull(CoberturaParser::parse('<not-xml'));
        self::assertNull(CoberturaParser::parse('<testsuite name="junit"/>'));
    }
}
