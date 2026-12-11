<?php
declare(strict_types=1);
namespace OCA\MemoCheck\Import;

use OCA\MemoCheck\Document\HtmlToBlocks;

/**
 * OT-03 — Notion workspace-export structure + conversion helpers.
 *
 * Pure static functions over an extracted zip tree — no Nextcloud
 * dependencies so the whole profile is unit-testable without a booted
 * server. ImportService::dryRunNotion/commitNotion consume this.
 *
 * Notion "Markdown & CSV" exports look like:
 *   Export-<id>/                             (single wrapper folder)
 *     Top Page <32-hex>.md
 *     Top Page <32-hex>/                     (child pages of that page)
 *       Child <32-hex>.md
 *     Database Name <32-hex>.csv             (table DB, one row per entry)
 *     Database Name <32-hex>/                (row pages for that DB)
 *       Row Title <32-hex>.md
 *     Database Name <32-hex>_all.csv         (alternate "all" flavor)
 *     image.png / attachments inside page folders
 * The "HTML" flavor is the same tree with .html files instead of .md.
 */
final class NotionExport {
	public const MAX_DEPTH = 3;          // sections may nest ≤3 per spec
	public const MAX_PROPS = 20;         // mirrors Mmd1::MAX_PROPS
	public const PROP_VALUE_CPS = 256;   // mirrors the FM-02 property limit
	private const ID_SUFFIX_RE = '/[ _]([0-9a-f]{32}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(_all)?$/i';

	/**
	 * Detect the export flavor from the staged tree. 'markdown_csv' when
	 * .md files exist, 'html' when only .html files exist, null otherwise.
	 */
	public static function detectFlavor(string $dir): ?string {
		$hasMd = false;
		$hasHtml = false;
		foreach (self::walkFiles($dir) as $rel) {
			$l = strtolower($rel);
			if (str_ends_with($l, '.md') || str_ends_with($l, '.markdown')) {
				$hasMd = true;
			} elseif (str_ends_with($l, '.html') || str_ends_with($l, '.htm')) {
				$hasHtml = true;
			}
		}
		if ($hasMd) {
			return 'markdown_csv';
		}
		return $hasHtml ? 'html' : null;
	}

	/** @return list<string> every file path below $dir, relative to $dir */
	public static function walkFiles(string $dir): array {
		$out = [];
		$it = new \RecursiveIteratorIterator(
			new \RecursiveDirectoryIterator($dir, \FilesystemIterator::SKIP_DOTS),
			\RecursiveIteratorIterator::SELF_FIRST);
		foreach ($it as $f) {
			if ($f->isFile()) {
				$out[] = substr($f->getPathname(), strlen(rtrim($dir, '/')) + 1);
			}
		}
		return $out;
	}

	/**
	 * A Notion export wraps everything in one top-level folder when the
	 * workspace was exported whole; a single-page export may not. Descend
	 * while exactly one entry exists and it is a directory.
	 */
	public static function exportRoot(string $dir): string {
		$cur = rtrim($dir, '/');
		while (true) {
			$entries = array_values(array_diff(scandir($cur) ?: [], ['.', '..', 'notion-plan.json']));
			if (count($entries) !== 1 || !is_dir($cur . '/' . $entries[0])) {
				return $cur;
			}
			$cur .= '/' . $entries[0];
		}
	}

	/**
	 * Strip the export extension and the trailing workspace id Notion
	 * appends to every folder and file ("Page abc123…def.md" → "Page").
	 */
	public static function cleanName(string $basename): string {
		$name = preg_replace('/\.(md|markdown|html|htm|csv)$/i', '', $basename) ?? $basename;
		$name = preg_replace(self::ID_SUFFIX_RE, '', $name) ?? $name;
		// The "_all" CSV variant keeps a second id-less suffix.
		$name = preg_replace('/_all$/i', '', $name) ?? $name;
		return trim($name) === '' ? 'Untitled' : trim($name);
	}

	/**
	 * CSV header cell → FM-14 property key (kebab-case, 1..32 chars) or
	 * null when nothing usable remains.
	 */
	public static function propKey(string $header): ?string {
		$k = strtolower(trim($header));
		$k = (string)preg_replace('/[^a-z0-9]+/', '-', $k);
		$k = trim($k, '-');
		$k = mb_substr($k, 0, 32);
		$k = trim($k, '-');
		return $k === '' ? null : $k;
	}

	/**
	 * RFC-4180 CSV parse (fgetcsv — quoted multiline and embedded commas
	 * handled; never a string-split).
	 * @return array{headers:list<string>,rows:list<list<string>>}
	 */
	public static function csvRows(string $path): array {
		$out = ['headers' => [], 'rows' => []];
		$fh = fopen($path, 'rb');
		if ($fh === false) {
			return $out;
		}
		// Strip a UTF-8 BOM if present — common in Notion exports.
		$bom = fread($fh, 3);
		if ($bom !== "\xEF\xBB\xBF") {
			rewind($fh);
		}
		$headers = fgetcsv($fh, 0, ',', '"', '');
		if (!is_array($headers)) {
			fclose($fh);
			return $out;
		}
		$out['headers'] = array_map(static fn($h) => trim((string)$h), $headers);
		while (($row = fgetcsv($fh, 0, ',', '"', '')) !== false) {
			$out['rows'][] = array_map(static fn($c) => (string)$c, $row);
		}
		fclose($fh);
		return $out;
	}

	/**
	 * One CSV row → FM-14 properties. Columns beyond the property budget
	 * and values past 256 codepoints are reported, never silently dropped
	 * or clipped.
	 *
	 * @param list<string> $headers
	 * @param list<string> $cells
	 * @param list<string> $reservedKeys keys the caller already owns
	 * @return array{props:array<string,string>,report:list<string>}
	 */
	public static function rowToProperties(array $headers, array $cells, array $reservedKeys): array {
		$props = [];
		$report = [];
		if (count($cells) > count($headers)) {
			// Ragged row: cells past the last header have no column to
			// belong to — name them instead of dropping them silently.
			$report[] = 'row carries ' . (count($cells) - count($headers)) . ' extra cell(s) with no column header — skipped';
		}
		$seen = $reservedKeys;
		$budget = self::MAX_PROPS - count($reservedKeys);
		foreach ($headers as $i => $h) {
			$v = trim((string)($cells[$i] ?? ''));
			if ($v === '') {
				continue;
			}
			$key = self::propKey($h);
			if ($key === null || in_array($key, $seen, true)) {
				$report[] = 'column "' . $h . '" could not be mapped to a property name and was skipped';
				continue;
			}
			if (count($props) >= $budget) {
				$report[] = 'column "' . $h . '" skipped — the per-page property limit is ' . self::MAX_PROPS;
				continue;
			}
			$seen[] = $key;
			// Properties must not carry raw HTML — keep the text; collapse
			// multiline cells into a single-line value.
			$v = trim(html_entity_decode(strip_tags($v), ENT_QUOTES | ENT_HTML5, 'UTF-8'));
			$v = trim((string)preg_replace('/\s+/u', ' ', $v));
			if (class_exists(\Normalizer::class)) {
				$v = \Normalizer::normalize($v, \Normalizer::FORM_C) ?: $v;
			}
			if (mb_strlen($v) > self::PROP_VALUE_CPS) {
				$v = mb_substr($v, 0, self::PROP_VALUE_CPS);
				$report[] = 'column "' . $h . '" exceeded 256 characters — the value was truncated';
			}
			$props[$key] = $v;
		}
		return ['props' => $props, 'report' => $report];
	}

	/**
	 * Notion-flavored Markdown → MMD1 text blocks.
	 *
	 *   # … ######      → heading1..3 (h4+ collapse into heading3)
	 *   - / *           → bulletItem    ("- [ ]" keeps the checkbox text)
	 *   1.              → orderedItem
	 *   >               → callout when the line starts with an emoji-ish
	 *                     icon run (Notion exports callouts with their
	 *                     icon), quote otherwise
	 *   <details>…      → toggles become a marked plain block + their
	 *                     content follows as ordinary blocks
	 *   | a | b |       → table rows as pipe-joined paragraph text
	 *   ![alt](src)     → collected into $imageRefs for the attachment
	 *                     pipeline (images are objects, not blocks)
	 *   inline HTML     → tags stripped, text kept
	 *
	 * @return array{blocks:list<array>,imageRefs:list<array{src:string,alt:string}>}
	 */
	public static function markdownToBlocks(string $md, array &$report): array {
		$md = str_replace(["\r\n", "\r"], "\n", $md);
		$blocks = [];
		$imageRefs = [];
		$lineCount = 0;
		$dropped = 0;
		$bid = static fn(): string => 'b' . bin2hex(random_bytes(8));
		$push = function (string $kind, string $text) use (&$blocks, &$lineCount, &$dropped, $bid): void {
			if ($lineCount >= 500) {
				// OT-03 loss-report honesty: content past the conversion
				// cap must be accounted for, never silently dropped.
				$dropped++;
				return;
			}
			$blocks[] = ['blockId' => $bid(), 'kind' => $kind, 'indent' => 0,
				'runs' => [['text' => $text, 'marks' => []]]];
			$lineCount++;
		};

		// Script/style blocks are removed whole (markup AND content) —
		// the spec AC is that no script survives conversion, matching
		// the HTML flavor's sanitizer behaviour. Removal is reported.
		$md = (string)preg_replace_callback(
			'/<(script|style)\b[^>]*>.*?<\/\1>/is',
			static function (array $m) use (&$report): string {
				$report[] = 'a <' . strtolower((string)$m[1]) . '> block was removed';
				return '';
			},
			$md);
		// Unclosed block (truncated export): everything from the opening
		// tag to EOF is script/style content — remove and report it too,
		// never let it survive as inert text without an account.
		$md = (string)preg_replace_callback(
			'/<(script|style)\b[^>]*>.*$/is',
			static function (array $m) use (&$report): string {
				$report[] = 'an unclosed <' . strtolower((string)$m[1]) . '> block was removed to end of file';
				return '';
			},
			$md);

		// Toggles: Notion exports them as <details><summary>T</summary>…</details>.
		// Spec: they become a marked plain block, content follows normally.
		$md = (string)preg_replace_callback(
			'/<details\b[^>]*>\s*<summary\b[^>]*>(.*?)<\/summary>(.*?)<\/details>/is',
			static function (array $m): string {
				$title = trim(html_entity_decode(strip_tags((string)$m[1]), ENT_QUOTES | ENT_HTML5, 'UTF-8'));
				$inner = trim((string)$m[2]);
				$inner = strip_tags($inner, '');
				return "\n[Toggle] " . $title . "\n" . trim($inner) . "\n";
			},
			$md);

		$inTable = false;
		foreach (explode("\n", $md) as $line) {
			$raw = $line;
			$line = rtrim($line);
			if (trim($line) === '') {
				$inTable = false;
				continue;
			}
			// Embedded images: collect for the attachment pipeline; the
			// line may carry several.
			if (preg_match_all('/!\[([^\]]*)\]\(([^)]+)\)/', $line, $mm, PREG_SET_ORDER)) {
				foreach ($mm as $m) {
					$imageRefs[] = ['src' => (string)$m[2], 'alt' => (string)$m[1]];
				}
				$line = trim((string)preg_replace('/!\[[^\]]*\]\([^)]*\)/', '', $line));
				if ($line === '') {
					continue;
				}
			}
			// Strip raw inline HTML but keep the text.
			$line = trim(html_entity_decode(strip_tags($line), ENT_QUOTES | ENT_HTML5, 'UTF-8'));
			if ($line === '') {
				continue;
			}
			if (preg_match('/^\s*\|(.+)\|\s*$/', $raw, $m)) {
				// Table row; skip the |---|---| separator lines.
				$cells = array_map('trim', explode('|', trim((string)$m[1])));
				if ($cells !== [] && !preg_match('/^[\-:\s|]+$/', implode('', $cells))) {
					$push('paragraph', implode(' | ', $cells));
					$inTable = true;
					continue;
				}
				if ($inTable) {
					continue;
				}
			}
			$inTable = false;
			if (preg_match('/^######\s+(.*)$/', $line, $m) || preg_match('/^#####\s+(.*)$/', $line, $m) || preg_match('/^####\s+(.*)$/', $line, $m)) {
				$push('heading3', $m[1]);
			} elseif (preg_match('/^###\s+(.*)$/', $line, $m)) {
				$push('heading3', $m[1]);
			} elseif (preg_match('/^##\s+(.*)$/', $line, $m)) {
				$push('heading2', $m[1]);
			} elseif (preg_match('/^#\s+(.*)$/', $line, $m)) {
				$push('heading1', $m[1]);
			} elseif (preg_match('/^>\s?(.*)$/', $line, $m)) {
				$text = $m[1];
				$push(self::looksLikeCallout($text) ? 'callout' : 'quote', $text);
			} elseif (preg_match('/^\s*[-*]\s+\[(x|X| )\]\s+(.*)$/', $line, $m)) {
				$push('bulletItem', (strtolower($m[1]) === 'x' ? '[x] ' : '[ ] ') . $m[2]);
			} elseif (preg_match('/^\s*[-*]\s+(.*)$/', $line, $m)) {
				$push('bulletItem', $m[1]);
			} elseif (preg_match('/^\s*\d+\.\s+(.*)$/', $line, $m)) {
				$push('orderedItem', $m[1]);
			} else {
				$push('paragraph', $line);
			}
		}
		if ($dropped > 0) {
			$report[] = $dropped . ' block(s) beyond the 500-block conversion cap were not imported — split the page or trim it, then re-import';
		}
		if ($blocks === []) {
			$blocks[] = ['blockId' => $bid(), 'kind' => 'paragraph', 'indent' => 0,
				'runs' => [['text' => '', 'marks' => []]]];
		}
		return ['blocks' => $blocks, 'imageRefs' => $imageRefs];
	}

	private const CALLOUT_MARK = "\u{2066}MMC-CO\u{2069}"; // invisible isolates — cannot collide with content
	private const TOGGLE_MARK = "\u{2066}MMC-TG\u{2069}";

	/**
	 * HTML-flavor page → MMD1 blocks. Notion-only markup (callout blocks,
	 * toggle details) is lifted to marker paragraphs by a DOM pre-pass,
	 * then converted by the shared paste-path sanitizer (HtmlToBlocks)
	 * and post-mapped to the shipped kinds — the sanitizer itself stays
	 * untouched.
	 *
	 * @return array{blocks:list<array>,checklistItems:list<array>,droppedImages:int}
	 */
	public static function htmlToBlocks(string $html): array {
		$dom = new \DOMDocument();
		@$dom->loadHTML('<?xml encoding="utf-8"?>' . $html, LIBXML_NOERROR | LIBXML_NOWARNING);
		$xp = new \DOMXPath($dom);
		foreach ($xp->query('//*[contains(concat(" ", normalize-space(@class), " "), " callout ")]') ?: [] as $el) {
			if (!$el instanceof \DOMElement || $el->parentNode === null) {
				continue;
			}
			$p = $dom->createElement('p', self::CALLOUT_MARK . $el->textContent);
			$el->parentNode->replaceChild($p, $el);
		}
		foreach ($xp->query('//details') ?: [] as $d) {
			if (!$d instanceof \DOMElement) {
				continue;
			}
			$title = '';
			foreach ($d->getElementsByTagName('summary') as $s) {
				$title = trim($s->textContent);
				$s->parentNode?->removeChild($s);
				break;
			}
			if ($d->parentNode !== null) {
				$p = $dom->createElement('p', self::TOGGLE_MARK . $title);
				$d->parentNode->insertBefore($p, $d);
			}
		}
		$conv = HtmlToBlocks::convert($dom->saveHTML() ?: $html);
		foreach ($conv['blocks'] as &$b) {
			$t = (string)($b['runs'][0]['text'] ?? '');
			if (str_starts_with($t, self::CALLOUT_MARK)) {
				$b['kind'] = 'callout';
				$b['runs'][0]['text'] = substr($t, strlen(self::CALLOUT_MARK));
			} elseif (str_starts_with($t, self::TOGGLE_MARK)) {
				$b['kind'] = 'paragraph';
				$b['runs'][0]['text'] = '[Toggle] ' . substr($t, strlen(self::TOGGLE_MARK));
			}
		}
		unset($b);
		return $conv;
	}

	/**
	 * Notion callouts export with the icon emoji as the first characters;
	 * a plain quote starts with a word character.
	 */
	private static function looksLikeCallout(string $text): bool {
		return $text !== '' && !preg_match('/^[\p{L}\p{N}\["\'\-*_]/u', $text);
	}
}
