<?php

declare(strict_types=1);

namespace OCA\MemoCheck\Service;

use OCA\MemoCheck\Document\Mmd1;

/**
 * DD-01: context assembly for "Ask your notes".
 *
 * Called only AFTER the AiService gauntlet passes — a denied ask must burn
 * zero index queries and zero content fetches (spec ordering rule;
 * testAskGateBeforeContextAssembly).
 *
 * Permission filtering happens at query time through
 * NotebookService::listPages/getPage, which resolve only rows the asker
 * can read — pages outside the asker's reach are never in the packet,
 * never counted, never hinted at.
 *
 * Prompt-injection containment (adversarial review R-02): note content is
 * attacker-controlled in shared notebooks. Every excerpt is (a) wrapped
 * in `<page>` data delimiters, (b) pre-cleaned — control characters
 * stripped, markdown headers and delimiter-shaped text neutralized so
 * planted content cannot impersonate the instruction layer or break out
 * of its delimiter. The client-side citation whitelist (panel renders
 * links only for uuids present in `sources`) is the hard third layer.
 */
class AskContextService {
	public const MAX_PAGES = 12;
	public const MAX_EXCERPT_CHARS = 2000;
	public const MAX_QUESTION_CHARS = 2000;
	private const MAX_TERMS = 12;
	private const MIN_TERM_LEN = 3;

	public function __construct(
		private readonly NotebookService $notebooks,
	) {
	}

	/**
	 * Question → query terms: lowercase word runs ≥3 chars, deduped,
	 * capped — the same shape `search()` uses to read the index.
	 * @return list<string>
	 */
	public static function terms(string $question): array {
		preg_match_all('/[\p{L}\p{N}]+/u', mb_strtolower($question), $m);
		$terms = [];
		foreach ($m[0] ?? [] as $w) {
			if (mb_strlen($w) >= self::MIN_TERM_LEN && !in_array($w, $terms, true)) {
				$terms[] = $w;
			}
			if (count($terms) >= self::MAX_TERMS) {
				break;
			}
		}
		return $terms;
	}

	/**
	 * R-02(b) excerpt pre-cleaning, applied before delimiter wrapping:
	 *  - control characters stripped (keep \n and \t)
	 *  - markdown headers neutralized (planted `# …` can't impersonate
	 *    the instruction layer)
	 *  - `<page`/`</page`-shaped text escaped so content can never break
	 *    out of its own delimiter or forge a second source
	 */
	public static function cleanExcerpt(string $text): string {
		$text = preg_replace('/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/u', '', $text) ?? '';
		$text = preg_replace('/^(\s*)#+\s*/m', '$1', $text) ?? $text;
		$text = str_ireplace(['<page', '</page'], ['< page', '< /page'], $text);
		return trim($text);
	}

	/** One source in the context packet, wrapped in its data delimiter. */
	public static function wrapPage(string $uuid, string $title, string $excerpt): string {
		$safeTitle = self::cleanExcerpt($title);
		return '<page uuid="' . $uuid . '" title="' . str_replace('"', "'", $safeTitle) . '">'
			. "\n" . $excerpt . "\n</page>";
	}

	/**
	 * Assemble the context packet: up to MAX_PAGES readable pages ranked
	 * by distinct-term matches (title hits weigh double), each excerpted
	 * to ≤MAX_EXCERPT_CHARS plaintext around its first match.
	 *
	 * @return array{sources: list<array{uuid:string,title:string}>, packet: string, indexStale: int}
	 */
	public function assemble(string $uid, string $question): array {
		$terms = self::terms($question);
		if ($terms === []) {
			return ['sources' => [], 'packet' => '', 'indexStale' => 0];
		}
		$scored = [];
		$indexStale = 0;
		foreach ($this->notebooks->listPages($uid) as $row) {
			$pageUuid = (string)($row['uuid'] ?? '');
			if (($row['indexState'] ?? 'current') !== 'current') {
				$indexStale++;
			}
			$page = $this->notebooks->getPage($uid, $pageUuid);
			if (!($page['success'] ?? false) || !is_array($page['page']['document'] ?? null)) {
				continue;
			}
			$doc = $page['page']['document'];
			$title = (string)($doc['page']['title'] ?? '');
			$text = Mmd1::extractPlainText($doc);
			$hayTitle = mb_strtolower($title);
			$hayText = mb_strtolower($text);
			$score = 0;
			$firstPos = null;
			foreach ($terms as $term) {
				$hit = $term === '' ? false : mb_strpos($hayTitle . "\n" . $hayText, $term);
				if ($hit === false) {
					continue;
				}
				$score += (mb_strpos($hayTitle, $term) !== false) ? 2 : 1;
				if ($firstPos === null || $hit < $firstPos) {
					$firstPos = $hit;
				}
			}
			if ($score === 0) {
				continue;
			}
			$scored[] = [
				'uuid' => $pageUuid,
				'title' => $title,
				'text' => $text,
				'pos' => $firstPos ?? 0,
				'score' => $score,
			];
		}
		usort($scored, static fn($a, $b) => $b['score'] <=> $a['score']);
		$scored = array_slice($scored, 0, self::MAX_PAGES);

		$sources = [];
		$blocks = [];
		foreach ($scored as $s) {
			// Excerpt centered on the first matched term when the page is
			// longer than the excerpt budget.
			$text = $s['text'];
			if (mb_strlen($text) > self::MAX_EXCERPT_CHARS) {
				$posInText = max(0, $s['pos'] - mb_strlen(mb_strtolower($s['title'])));
				$start = max(0, $posInText - intdiv(self::MAX_EXCERPT_CHARS, 4));
				$text = mb_substr($text, $start, self::MAX_EXCERPT_CHARS);
			}
			$excerpt = self::cleanExcerpt($text);
			$sources[] = ['uuid' => $s['uuid'], 'title' => $s['title']];
			$blocks[] = self::wrapPage($s['uuid'], $s['title'], $excerpt);
		}
		$packet = implode("\n\n", $blocks);
		// Index-freshness honesty (failure mode "index staleness"): when
		// the index reports drifted rows, the packet says so up front.
		if ($indexStale > 0) {
			$packet = '[index note: ' . $indexStale . ' source page(s) may lag the latest edits]'
				. ($packet === '' ? '' : "\n\n" . $packet);
		}
		return ['sources' => $sources, 'packet' => $packet, 'indexStale' => $indexStale];
	}
}
