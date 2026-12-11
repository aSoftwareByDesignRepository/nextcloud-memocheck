<?php

declare(strict_types=1);

namespace OCA\MemoCheck\Document;

/**
 * FM-17 conversion contract: extracted HTML → constrained MMD1 AST.
 * One allowlisted ruleset shared by clip capture (server-side) and the
 * paste path — clipper content is indistinguishable in kind from pasted
 * content. Everything not on the allowlist is flattened to its text;
 * scripts/styles/iframes are dropped entirely; tables preserve rows/cells
 * as text (pipe-joined, honest text not fake structure); images are NOT
 * embedded here — attachment binding happens in the capture pipeline.
 */
final class HtmlToBlocks {
	private const MAX_BLOCKS = 500;
	private const MAX_RUN_TEXT = 20000;
	private const URL_RE = '/^(https?:\/\/|\/|mailto:)[^"\'<>\s]+$/i';

	/**
	 * @return array{ok:bool,blocks?:list<array>,checklistItems?:list<array>,droppedImages?:int,errors?:list<string>}
	 */
	public static function convert(string $html): array {
		$html = trim($html);
		if ($html === '') return ['ok' => false, 'errors' => ['html: empty']];
		if (strlen($html) > 2_000_000) return ['ok' => false, 'errors' => ['html: exceeds 2MB']];

		$doc = new \DOMDocument();
		$doc->loadHTML('<?xml encoding="utf-8"?><body>' . $html . '</body>', LIBXML_NOERROR | LIBXML_NOWARNING);
		$body = $doc->getElementsByTagName('body')->item(0);
		if ($body === null) return ['ok' => false, 'errors' => ['html: unparseable']];

		$blocks = [];
		$checklistItems = [];
		$droppedImages = 0;
		self::walkChildren($body, $blocks, $checklistItems, $droppedImages, 0);
		// Drop fully-empty paragraphs produced by whitespace-only wrappers.
		$blocks = array_values(array_filter($blocks, static fn($b) => self::blockHasText($b)));
		return ['ok' => true, 'blocks' => array_slice($blocks, 0, self::MAX_BLOCKS), 'checklistItems' => array_slice($checklistItems, 0, self::MAX_BLOCKS), 'droppedImages' => $droppedImages];
	}

	private static function blockHasText(array $b): bool {
		foreach (($b['runs'] ?? []) as $r) if (($r['text'] ?? '') !== '') return true;
		return false;
	}

	private static function bid(): string {
		return 'b' . bin2hex(random_bytes(8));
	}

	/** @param list<array> $blocks @param list<array> $items */
	private static function walkChildren(\DOMNode $node, array &$blocks, array &$items, int &$dropped, int $indent): void {
		foreach ($node->childNodes as $child) {
			if (count($blocks) + count($items) >= self::MAX_BLOCKS) return;
			self::walk($child, $blocks, $items, $dropped, $indent);
		}
	}

	/** @param list<array> $blocks @param list<array> $items */
	private static function walk(\DOMNode $n, array &$blocks, array &$items, int &$dropped, int $indent): void {
		if ($n instanceof \DOMText) return; // stray top-level text handled inside blocks
		if (!$n instanceof \DOMElement) return;
		$tag = strtolower($n->tagName);
		switch ($tag) {
			case 'h1': $blocks[] = self::block('heading1', self::runs($n)); return;
			case 'h2': $blocks[] = self::block('heading2', self::runs($n)); return;
			case 'h3': case 'h4': case 'h5': case 'h6': $blocks[] = self::block('heading3', self::runs($n)); return;
			case 'p': case 'div': case 'section': case 'article':
				// Containers with only block children flatten; mixed content → one paragraph per element if it carries text.
				if (self::hasBlockChildren($n)) { self::walkChildren($n, $blocks, $items, $dropped, $indent); return; }
				$blocks[] = self::block('paragraph', self::runs($n));
				return;
			case 'blockquote':
				foreach (self::runs($n) as $r) $r['marks']['italic'] = true;
				$blocks[] = self::block('paragraph', self::runs($n));
				return;
			case 'pre': case 'code':
				$r = [['text' => self::clipText($n->textContent), 'marks' => ['code' => true]]];
				$blocks[] = self::block('paragraph', $r);
				return;
			case 'ul':
				foreach ($n->childNodes as $li) {
					if (!($li instanceof \DOMElement) || strtolower($li->tagName) !== 'li') continue;
					if (count($blocks) + count($items) >= self::MAX_BLOCKS) return;
					if (self::isCheckboxLi($li)) { $items[] = ['blockId' => self::bid(), 'indent' => $indent, 'checked' => self::checkboxChecked($li), 'runs' => self::runs($li)]; }
					else { $blocks[] = self::block('bulletItem', self::runs($li), $indent); }
				}
				return;
			case 'ol':
				foreach ($n->childNodes as $li) {
					if (!($li instanceof \DOMElement) || strtolower($li->tagName) !== 'li') continue;
					if (count($blocks) + count($items) >= self::MAX_BLOCKS) return;
					$blocks[] = self::block('orderedItem', self::runs($li), $indent);
				}
				return;
			case 'table':
				foreach ($n->getElementsByTagName('tr') as $tr) {
					if (count($blocks) >= self::MAX_BLOCKS) return;
					$cells = [];
					foreach ($tr->childNodes as $c) {
						if ($c instanceof \DOMElement && in_array(strtolower($c->tagName), ['td', 'th'], true)) {
							$cells[] = trim($c->textContent);
						}
					}
					if ($cells !== []) $blocks[] = self::block('paragraph', [['text' => self::clipText(implode(' | ', $cells)), 'marks' => []]]);
				}
				return;
			case 'img':
				$dropped++;
				return;
			case 'br':
				return;
			case 'script': case 'style': case 'iframe': case 'noscript': case 'template': case 'svg': case 'video': case 'form':
				return;
			default:
				// Unknown wrapper (span, figure, main, header, footer, dl…): flatten children.
				self::walkChildren($n, $blocks, $items, $dropped, $indent);
				return;
		}
	}

	private static function hasBlockChildren(\DOMElement $el): bool {
		foreach ($el->childNodes as $c) {
			if ($c instanceof \DOMElement && in_array(strtolower($c->tagName), ['p','div','section','article','h1','h2','h3','h4','h5','h6','ul','ol','table','blockquote','pre'], true)) return true;
		}
		return false;
	}

	private static function isCheckboxLi(\DOMElement $li): bool {
		foreach ($li->getElementsByTagName('input') as $in) {
			if (strtolower($in->getAttribute('type')) === 'checkbox') return true;
		}
		return false;
	}

	private static function checkboxChecked(\DOMElement $li): bool {
		foreach ($li->getElementsByTagName('input') as $in) {
			if (strtolower($in->getAttribute('type')) === 'checkbox') return $in->hasAttribute('checked');
		}
		return false;
	}

	/** @return list<array{text:string,marks:array,link?:array}> */
	private static function runs(\DOMElement $el, array $marks = []): array {
		$runs = [];
		foreach ($el->childNodes as $c) {
			if ($c instanceof \DOMText) {
				$t = self::clipText($c->textContent);
				if ($t !== '') $runs[] = array_filter(['text' => $t, 'marks' => $marks]);
				continue;
			}
			if (!$c instanceof \DOMElement) continue;
			$tag = strtolower($c->tagName);
			$m = $marks;
			switch ($tag) {
				case 'b': case 'strong': $m['bold'] = true; break;
				case 'i': case 'em': $m['italic'] = true; break;
				case 'u': $m['underline'] = true; break;
				case 's': case 'del': case 'strike': $m['strike'] = true; break;
				case 'code': case 'kbd': case 'samp': $m['code'] = true; break;
				case 'mark': $m['highlight'] = true; break;
				case 'input': case 'img': case 'br': continue 2;
				case 'a':
					foreach (self::runs($c, $m) as $r) {
						$href = $c->getAttribute('href');
						if (is_string($href) && preg_match(self::URL_RE, $href)) $r['link'] = ['href' => $href];
						$runs[] = $r;
					}
					continue 2;
				default: break; // span etc: same marks, recurse
			}
			foreach (self::runs($c, $m) as $r) $runs[] = $r;
		}
		// Merge adjacent runs with identical marks and no link.
		$out = [];
		foreach ($runs as $r) {
			$last = $out === [] ? null : $out[count($out) - 1];
			if ($last !== null && ($last['marks'] ?? []) === ($r['marks'] ?? []) && ($last['link'] ?? null) === ($r['link'] ?? null)) {
				$out[count($out) - 1]['text'] .= $r['text'];
			} else {
				$out[] = $r;
			}
		}
		return $out;
	}

	private static function block(string $kind, array $runs, int $indent = 0): array {
		return ['blockId' => self::bid(), 'kind' => $kind, 'indent' => $indent, 'runs' => $runs === [] ? [['text' => '', 'marks' => []]] : $runs];
	}

	private static function clipText(string $t): string {
		$t = preg_replace('/\s+/u', ' ', $t) ?? $t;
		return mb_substr($t, 0, self::MAX_RUN_TEXT);
	}
}
