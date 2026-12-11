<?php
/** OT-03/OT-04 unit layer (SPEC §9): pure helpers, no booted server. */

declare(strict_types=1);

namespace OCA\MemoCheck\Tests\Unit\Import;

use OCA\MemoCheck\Import\DocBundle;
use OCA\MemoCheck\Import\NotionExport;
use PHPUnit\Framework\TestCase;

class NotionExportTest extends TestCase
{
	public function testDetectFlavorByManifestNotFilename(): void
	{
		$dir = sys_get_temp_dir() . '/mmc_nt_' . bin2hex(random_bytes(4));
		mkdir($dir . '/sub', 0700, true);
		try {
			file_put_contents($dir . '/sub/Page.html', '<html><body>x</body></html>');
			$this->assertSame('html', NotionExport::detectFlavor($dir));
			file_put_contents($dir . '/sub/Page.md', '# x');
			$this->assertSame('markdown_csv', NotionExport::detectFlavor($dir));
		} finally {
			@unlink($dir . '/sub/Page.html');
			@unlink($dir . '/sub/Page.md');
			@rmdir($dir . '/sub');
			@rmdir($dir);
		}
	}

	public function testCsvRowsHandlesMultilineQuotedCells(): void
	{
		$path = tempnam(sys_get_temp_dir(), 'mmc_csv_');
		file_put_contents($path, "\xEF\xBB\xBFName,Notes\nRow A,\"line one\nline two, with comma\"\n");
		try {
			$r = NotionExport::csvRows($path);
			$this->assertSame(['Name', 'Notes'], $r['headers']);
			$this->assertStringContainsString('line two, with comma', $r['rows'][0][1]);
		} finally {
			@unlink($path);
		}
	}

	public function testRowToPropertiesReportsTruncationDuplicateAndExtraCells(): void
	{
		$r = NotionExport::rowToProperties(
			['Name', 'Status', 'Status', 'Notes'],
			['Row1', 'open', 'closed', str_repeat('x', 300), 'EXTRA'],
			['imported-from', 'source'],
		);
		$this->assertSame(256, mb_strlen($r['props']['notes'] ?? ''));
		$joined = implode("\n", $r['report']);
		$this->assertStringContainsString('truncated', $joined);
		$this->assertStringContainsString('extra cell', $joined);
		$this->assertStringContainsString('could not be mapped', $joined);
	}

	public function testMarkdownOverBlockCapReportsDroppedBlocks(): void
	{
		$md = implode("\n", array_map(static fn(int $i): string => 'Line ' . $i . ' content', range(1, 620)));
		$report = [];
		$c = NotionExport::markdownToBlocks($md, $report);
		$this->assertCount(500, $c['blocks']);
		$this->assertNotEmpty($report, 'blocks past the cap must appear in the loss report (NN-03)');
		$this->assertStringContainsString('120 block(s) beyond the 500-block conversion cap were not imported', implode("\n", $report));
	}

	public function testMarkdownCalloutToggleAndNoScriptSurvival(): void
	{
		$report = [];
		$c = NotionExport::markdownToBlocks(
			"# Title\n> \u{1F4A1} a callout\n<details><summary>Tog</summary>inner</details>\n<script>alert(1)</script>\nplain",
			$report,
		);
		$kinds = array_column($c['blocks'], 'kind');
		$this->assertContains('callout', $kinds);
		$text = implode(' ', array_map(static fn(array $b): string => (string)($b['runs'][0]['text'] ?? ''), $c['blocks']));
		$this->assertStringNotContainsString('alert(1)', $text);
		$this->assertStringContainsString('[Toggle] Tog', $text);
	}

	public function testUnclosedScriptRemovedAndReported(): void
	{
		$report = [];
		$c = NotionExport::markdownToBlocks("# Title\n<script>alert(3)", $report);
		$text = implode(' ', array_map(static fn(array $b): string => (string)($b['runs'][0]['text'] ?? ''), $c['blocks']));
		$this->assertStringNotContainsString('alert(3)', $text);
		$this->assertStringContainsString('unclosed <script>', implode("\n", $report));
	}

	public function testHtmlFlavorStripsScriptAndMapsCallout(): void
	{
		$html = '<html><body><script>alert(2)</script>'
			. '<div class="callout"><p>Heads up</p></div><p>Body text</p></body></html>';
		$conv = NotionExport::htmlToBlocks($html);
		$text = implode(' ', array_map(static fn(array $b): string => (string)($b['runs'][0]['text'] ?? ''), $conv['blocks']));
		$this->assertStringNotContainsString('alert(2)', $text);
		$this->assertStringContainsString('Heads up', $text);
		$kinds = array_column($conv['blocks'], 'kind');
		$this->assertContains('callout', $kinds);
	}

	public function testDocBundleClassifyAndDocxText(): void
	{
		$this->assertTrue(DocBundle::classify('a/b.PDF')['supported']);
		$this->assertTrue(DocBundle::classify('a/b.docx')['supported']);
		$this->assertFalse(DocBundle::classify('a/b.one')['supported']);
		$this->assertFalse(DocBundle::classify('a/b.xlsx')['supported']);

		$path = tempnam(sys_get_temp_dir(), 'mmc_docx_') . '.docx';
		$zip = new \ZipArchive();
		$this->assertTrue($zip->open($path, \ZipArchive::CREATE | \ZipArchive::OVERWRITE) === true);
		$zip->addFromString('word/document.xml', '<w:document><w:body><w:p><w:r><w:t>Hello bundle</w:t></w:r></w:p></w:body></w:document>');
		$zip->close();
		try {
			$ex = DocBundle::extractText($path, 'docx');
			$this->assertStringContainsString('Hello bundle', $ex['text']);
		} finally {
			@unlink($path);
		}
	}
}
