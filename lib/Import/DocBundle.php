<?php
declare(strict_types=1);
namespace OCA\MemoCheck\Import;

/**
 * OT-04 Path B — document-bundle profile (OneNote desktop-exported
 * PDF/DOCX zips, and any mixed document zip).
 *
 * Pure static helpers over an extracted zip tree — no Nextcloud
 * dependencies. ImportService::dryRunBundle/commitBundle consume this.
 *
 * Honesty contract (spec OT-04): a bundle import is "the archive you can
 * still read and search" — each file becomes a page carrying the original
 * file as an embedded `file` object plus extracted plaintext. Extraction
 * is best-effort: when a file yields no text (scanned PDF, damaged docx)
 * the page still imports and the report names the file and why.
 */
final class DocBundle {
	public const SUPPORTED = ['pdf' => 'PDF document', 'docx' => 'Word document', 'txt' => 'Text file', 'md' => 'Markdown file', 'rtf' => 'Rich text'];
	/** Cap per extracted-text block — beyond this, search value is noise. */
	private const MAX_TEXT = 16000;
	private const MAX_PDF_STREAMS = 400;

	/**
	 * Classify one staged file for the bundle profile.
	 * @return array{supported:bool,type:string,label:string}
	 */
	public static function classify(string $name): array {
		$ext = strtolower(pathinfo($name, PATHINFO_EXTENSION));
		if (isset(self::SUPPORTED[$ext])) {
			return ['supported' => true, 'type' => $ext, 'label' => self::SUPPORTED[$ext]];
		}
		if (in_array($ext, ['doc', 'xls', 'xlsx', 'ppt', 'pptx', 'odt', 'pages'], true)) {
			return ['supported' => false, 'type' => $ext, 'label' => 'unsupported format'];
		}
		return ['supported' => false, 'type' => $ext, 'label' => 'not a document'];
	}

	/** Clean page title from a filename (extension stripped). */
	public static function fileTitle(string $name): string {
		$t = trim((string)preg_replace('/\.[a-z0-9]+$/i', '', basename($name)));
		return $t === '' ? 'Untitled' : mb_substr($t, 0, 200);
	}

	/**
	 * Best-effort plaintext extraction for search indexing.
	 * @return array{text:string,truncated:bool,reason:string} reason set when text is empty
	 */
	public static function extractText(string $path, string $type): array {
		switch ($type) {
			case 'docx':
				return self::docxText($path);
			case 'pdf':
				return self::pdfText($path);
			case 'txt':
			case 'md':
			case 'rtf':
				$raw = @file_get_contents($path);
				if (!is_string($raw) || trim($raw) === '') {
					return ['text' => '', 'truncated' => false, 'reason' => 'the file is empty or unreadable'];
				}
				if ($type === 'rtf') {
					$raw = self::rtfStrip($raw);
				}
				return self::clip($raw);
		}
		return ['text' => '', 'truncated' => false, 'reason' => 'unsupported format'];
	}

	/** @return array{text:string,truncated:bool,reason:string} */
	private static function clip(string $text): array {
		$text = trim((string)preg_replace('/[ \t]+/', ' ', $text));
		if ($text === '') {
			return ['text' => '', 'truncated' => false, 'reason' => 'no readable text found'];
		}
		if (mb_strlen($text) > self::MAX_TEXT) {
			return ['text' => mb_substr($text, 0, self::MAX_TEXT), 'truncated' => true, 'reason' => ''];
		}
		return ['text' => $text, 'truncated' => false, 'reason' => ''];
	}

	/** DOCX = zip containing word/document.xml; strip markup to text. */
	private static function docxText(string $path): array {
		$zip = new \ZipArchive();
		if ($zip->open($path) !== true) {
			return ['text' => '', 'truncated' => false, 'reason' => 'not a readable .docx package'];
		}
		$xml = $zip->getFromName('word/document.xml');
		$zip->close();
		if (!is_string($xml) || $xml === '') {
			return ['text' => '', 'truncated' => false, 'reason' => 'the .docx has no document body'];
		}
		// Paragraph + break boundaries become newlines before tag strip.
		$xml = (string)preg_replace('/<w:(p|br|tab)\b[^>]*\/?>/', "\n", $xml);
		$text = html_entity_decode(strip_tags($xml), ENT_QUOTES | ENT_XML1, 'UTF-8');
		$text = (string)preg_replace('/\n{3,}/', "\n\n", $text);
		$out = self::clip($text);
		if ($out['text'] === '') {
			$out['reason'] = 'the .docx body carries no text';
		}
		return $out;
	}

	/**
	 * Minimal real PDF extractor: inflate FlateDecode streams and pull
	 * text-showing operators ((…) Tj, […] TJ, ' and "). Catches the
	 * common single- and multi-page desktop export; scanned or
	 * CMap-remapped PDFs yield little or nothing — reported honestly.
	 */
	private static function pdfText(string $path): array {
		$raw = @file_get_contents($path);
		if (!is_string($raw) || !str_starts_with(ltrim($raw), '%PDF')) {
			return ['text' => '', 'truncated' => false, 'reason' => 'not a readable PDF'];
		}
		$chunks = [];
		if (preg_match_all('/stream\r?\n(.*?)\r?\nendstream/s', $raw, $m)) {
			foreach (array_slice($m[1], 0, self::MAX_PDF_STREAMS) as $s) {
				$inflated = @gzuncompress($s);
				if (is_string($inflated) && $inflated !== '') {
					$chunks[] = $inflated;
				} elseif (str_contains($s, 'Tj') || str_contains($s, 'TJ')) {
					$chunks[] = $s; // uncompressed stream
				}
			}
		}
		$text = '';
		foreach ($chunks as $c) {
			// (…)Tj — literal strings, and […]TJ arrays
			if (preg_match_all('/\(((?:[^()\\\\]|\\\\.)*)\)\s*(?:Tj|\')/s', $c, $tm)) {
				foreach ($tm[1] as $t) {
					$text .= self::pdfUnescape($t) . ' ';
				}
			}
			if (preg_match_all('/\[((?:[^\[\]\\\\]|\\\\.)*)\]\s*TJ/s', $c, $tm)) {
				foreach ($tm[1] as $arr) {
					if (preg_match_all('/\(((?:[^()\\\\]|\\\\.)*)\)/', $arr, $am)) {
						foreach ($am[1] as $t) {
							$text .= self::pdfUnescape($t) . ' ';
						}
					}
				}
			}
		}
		$out = self::clip((string)preg_replace('/\s+/', ' ', $text));
		if ($out['text'] === '') {
			$out['reason'] = 'no extractable text — likely a scanned image PDF';
		}
		return $out;
	}

	private static function pdfUnescape(string $s): string {
		return (string)preg_replace_callback(
			'/\\\\(n|r|t|b|f|\(|\)|\\\\|[0-7]{1,3})/',
			static function (array $m): string {
				$c = $m[1];
				return match (true) {
					$c === 'n' => "\n", $c === 'r' => "\r", $c === 't' => "\t",
					$c === 'b' => "\x08", $c === 'f' => "\x0c",
					$c === '(', $c === ')', $c === '\\' => $c,
					ctype_digit($c) => chr((int)octdec($c)),
					default => $c,
				};
			}, $s);
	}

	/** Very small RTF stripper — control words + groups removed. */
	private static function rtfStrip(string $rtf): string {
		$rtf = (string)preg_replace('/\{\\\\\*\\\\[a-z]+[^}]*\}/i', '', $rtf); // destination groups
		$rtf = (string)preg_replace('/\\\\[a-z]+-?\d* ?/i', '', $rtf);        // control words
		$rtf = str_replace(['{', '}', '\\'], '', $rtf);
		return $rtf;
	}
}
