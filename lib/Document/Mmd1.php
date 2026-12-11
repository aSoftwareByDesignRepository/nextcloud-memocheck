<?php

declare(strict_types=1);

namespace OCA\MemoCheck\Document;

/**
 * MMD1 — authoritative server-side port of _shared/memocheck-core/src/mmd1.ts.
 * tests/parity.test.mjs runs both implementations against the golden corpus.
 */
final class Mmd1 {
	public const FORMAT = 'mmpage';
	public const VERSION = 1;
	public const MAX_OBJECTS = 1000;
	public const MAX_PAGE_BYTES = 5242880;
	public const MAX_TEXT_CODEPOINTS = 100000;
	public const MAX_STROKE_POINTS = 20000;
	public const MAX_STROKES_PER_PAGE = 500;
	public const MAX_TAGS = 20;
	public const MAX_PROPS = 20;
	public const MAX_TABLE_ROWS = 100;
	public const MAX_TABLE_COLS = 20;
	public const MAX_WAVEFORM_POINTS = 200;

	private const UUID_RE = '/^[0-9a-f]{8}-[0-9a-f]{4}-[47][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i';
	private const ISO_UTC_RE = '/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/';
	private const PROP_KEY_RE = '/^[a-z0-9][a-z0-9-]*$/';
	private const HEX_RE = '/^#[0-9a-fA-F]{6}(?:[0-9a-fA-F]{2})?$/';
	private const LINK_RE = '/^(https?:\/\/[^\s"\'<>]{1,2000}|mailto:[^\s"\'<>]{1,320}|memocheck:page\/[0-9a-f-]{36})$/i';

	/** @return array{ok:bool,value?:array,errors?:list<string>} */
	public static function validateDocument(mixed $doc): array {
		$errors = [];
		if (!is_array($doc) || (array_is_list($doc) && $doc !== [])) {
			return ['ok' => false, 'errors' => ['document: must be object']];
		}
		self::strictKeys($doc, ['format', 'version', 'page'], 'document', $errors);
		if (($doc['format'] ?? null) !== self::FORMAT) {
			$errors[] = 'format: must be ' . self::FORMAT;
		}
		if (($doc['version'] ?? null) !== self::VERSION) {
			$errors[] = 'version: must be ' . self::VERSION;
		}
		$page = $doc['page'] ?? null;
		if (!self::isObject($page)) {
			$errors[] = 'page: required object';
			return ['ok' => false, 'errors' => $errors];
		}
		self::strictKeys($page, ['uuid', 'title', 'createdAt', 'updatedAt', 'tags', 'properties', 'canvas', 'objects'], 'page', $errors);
		if (!is_string($page['uuid'] ?? null) || !preg_match(self::UUID_RE, $page['uuid'])) {
			$errors[] = 'page.uuid: must be a v4/v7 uuid';
		}
		self::checkText($page['title'] ?? null, 'page.title', $errors, 1, null, true);
		foreach (['createdAt', 'updatedAt'] as $k) {
			if (!is_string($page[$k] ?? null) || !preg_match(self::ISO_UTC_RE, $page[$k])) {
				$errors[] = 'page.' . $k . ': ISO-8601 UTC timestamp';
			}
		}
		$tags = $page['tags'] ?? null;
		if (!is_array($tags) || !array_is_list($tags)) {
			$errors[] = 'page.tags: must be array';
		} else {
			if (count($tags) > self::MAX_TAGS) $errors[] = 'page.tags: max ' . self::MAX_TAGS;
			$seen = [];
			foreach ($tags as $i => $t) {
				if (!is_string($t)) { $errors[] = 'page.tags[' . $i . ']: must be string'; continue; }
				$len = self::cpLen($t);
				if ($len < 1 || $len > 48) $errors[] = 'page.tags[' . $i . ']: 1..48 codepoints';
				if ($t !== trim($t)) $errors[] = 'page.tags[' . $i . ']: no leading/trailing whitespace';
				if ($t !== self::nfc($t)) $errors[] = 'page.tags[' . $i . ']: must be NFC';
				if (self::rawHtml($t)) $errors[] = 'page.tags[' . $i . ']: raw HTML/script is not allowed';
				$k = self::casefold($t);
				if (isset($seen[$k])) $errors[] = 'page.tags[' . $i . ']: duplicate (casefold)';
				$seen[$k] = true;
			}
		}
		$props = $page['properties'] ?? null;
		if (!self::isObject($props)) {
			$errors[] = 'page.properties: must be object';
		} else {
			if (count($props) > self::MAX_PROPS) $errors[] = 'page.properties: max ' . self::MAX_PROPS;
			foreach ($props as $k => $v) {
				if (!is_string($k) || self::cpLen($k) < 1 || self::cpLen($k) > 32 || !preg_match(self::PROP_KEY_RE, $k)) {
					$errors[] = 'page.properties.' . $k . ': kebab-case key 1..32 chars';
				}
				if (!is_string($v)) { $errors[] = 'page.properties.' . $k . ': must be string'; continue; }
				if (self::cpLen($v) > 256) $errors[] = 'page.properties.' . $k . ': max 256 codepoints';
				if ($v !== self::nfc($v)) $errors[] = 'page.properties.' . $k . ': must be NFC';
				if (self::rawHtml($v)) $errors[] = 'page.properties.' . $k . ': raw HTML/script is not allowed';
			}
		}
		$canvas = $page['canvas'] ?? null;
		if (!self::isObject($canvas) || !in_array($canvas['background'] ?? null, ['blank', 'ruled', 'grid'], true)) {
			$errors[] = 'page.canvas.background: blank|ruled|grid';
		} else {
			self::strictKeys($canvas, ['background'], 'page.canvas', $errors);
		}
		$objects = $page['objects'] ?? null;
		if (!is_array($objects) || !array_is_list($objects)) {
			$errors[] = 'page.objects: must be array';
		} else {
			if (count($objects) > self::MAX_OBJECTS) $errors[] = 'page.objects: max ' . self::MAX_OBJECTS;
			$seen = [];
			$strokeCounter = 0;
			foreach ($objects as $i => $o) {
				self::validateObject($o, 'page.objects[' . $i . ']', $errors, $strokeCounter);
				if (is_array($o) && is_string($o['uuid'] ?? null)) {
					$l = strtolower($o['uuid']);
					if (isset($seen[$l])) $errors[] = 'page.objects[' . $i . '].uuid: duplicate';
					$seen[$l] = true;
				}
			}
			if ($strokeCounter > self::MAX_STROKES_PER_PAGE) {
				$errors[] = 'page.objects: max ' . self::MAX_STROKES_PER_PAGE . ' ink strokes per page';
			}
		}
		if ($errors !== []) return ['ok' => false, 'errors' => $errors];
		$bytes = strlen(self::canonicalizeDocument($doc));
		if ($bytes > self::MAX_PAGE_BYTES) return ['ok' => false, 'errors' => ['document: max ' . self::MAX_PAGE_BYTES . ' bytes']];
		return ['ok' => true, 'value' => $doc];
	}

	/** @param list<string> $errors */
	private static function strictKeys(array $v, array $allowed, string $path, array &$errors): void {
		foreach (array_keys($v) as $k) {
			if (!in_array((string)$k, $allowed, true)) $errors[] = $path . '.' . $k . ': unknown field';
		}
	}

	private static function isObject(mixed $v): bool {
		return is_array($v) && ($v === [] || !array_is_list($v));
	}

	private static function cpLen(string $s): int {
		return mb_strlen($s, 'UTF-8');
	}

	private static function nfc(string $s): string {
		$n = \Normalizer::normalize($s, \Normalizer::FORM_C);
		return $n === false ? $s : $n;
	}

	public static function casefold(string $s): string {
		return mb_convert_case(self::nfc($s), MB_CASE_FOLD, 'UTF-8');
	}

	public static function cleanText(string $s): string {
		$n = self::nfc($s);
		return (string)preg_replace('/[\x{0000}-\x{0008}\x{000B}\x{000C}\x{000E}-\x{001F}\x{007F}\x{200B}-\x{200D}\x{FEFF}]/u', '', $n);
	}

	private static function rawHtml(string $s): bool {
		return (bool)preg_match('/<\s*\/?\s*[a-zA-Z][a-zA-Z0-9:-]*(?:\s[^>]*)?>/u', $s)
			|| (bool)preg_match('/javascript\s*:/iu', $s);
	}

	/** @param list<string> $errors */
	private static function checkText(mixed $v, string $path, array &$errors, ?int $min = null, ?int $max = null, bool $html = false): void {
		if (!is_string($v)) { $errors[] = $path . ': must be string'; return; }
		$len = self::cpLen($v);
		if ($min !== null && $len < $min) $errors[] = $path . ': min ' . $min . ' codepoints';
		if ($max !== null && $len > $max) $errors[] = $path . ': max ' . $max . ' codepoints';
		if ($v !== self::nfc($v)) $errors[] = $path . ': must be NFC';
		if ($html && self::rawHtml($v)) $errors[] = $path . ': raw HTML/script is not allowed';
	}

	/** @param list<string> $errors */
	private static function validateMarks(mixed $v, string $path, array &$errors): void {
		if (!self::isObject($v)) { $errors[] = $path . ': must be object'; return; }
		self::strictKeys($v, ['bold', 'italic', 'underline', 'strike', 'code', 'highlight'], $path, $errors);
		foreach ($v as $k => $val) {
			if (!is_bool($val)) $errors[] = $path . '.' . $k . ': must be boolean';
		}
	}

	/** @param list<string> $errors */
	private static function validateLink(mixed $v, string $path, array &$errors): void {
		if (!self::isObject($v)) { $errors[] = $path . ': must be object'; return; }
		self::strictKeys($v, ['href', 'title'], $path, $errors);
		if (!is_string($v['href'] ?? null) || $v['href'] === '') { $errors[] = $path . '.href: required'; return; }
		if (!preg_match(self::LINK_RE, $v['href'])) $errors[] = $path . '.href: disallowed link scheme';
		if (array_key_exists('title', $v)) self::checkText($v['title'], $path . '.title', $errors, null, 512, true);
	}

	/** @param list<string> $errors */
	private static function validateRuns(mixed $v, string $path, array &$errors, ?int &$counter = null): void {
		if (!is_array($v) || !array_is_list($v)) { $errors[] = $path . ': must be array'; return; }
		foreach ($v as $i => $r) {
			$rp = $path . '[' . $i . ']';
			if (!self::isObject($r)) { $errors[] = $rp . ': must be object'; continue; }
			self::strictKeys($r, ['text', 'marks', 'link'], $rp, $errors);
			if (!is_string($r['text'] ?? null)) { $errors[] = $rp . '.text: must be string'; continue; }
			if ($r['text'] !== self::nfc($r['text'])) $errors[] = $rp . '.text: must be NFC';
			if (self::rawHtml($r['text'])) $errors[] = $rp . '.text: raw HTML/script is not allowed';
			if ($counter !== null) $counter += self::cpLen($r['text']);
			if (array_key_exists('marks', $r)) self::validateMarks($r['marks'], $rp . '.marks', $errors);
			if (array_key_exists('link', $r)) self::validateLink($r['link'], $rp . '.link', $errors);
		}
	}

	/** @param list<string> $errors */
	private static function validateTextBlocks(mixed $v, string $path, array &$errors, int &$counter): void {
		if (!is_array($v) || !array_is_list($v)) { $errors[] = $path . ': must be array'; return; }
		foreach ($v as $i => $b) {
			$bp = $path . '[' . $i . ']';
			if (!self::isObject($b)) { $errors[] = $bp . ': must be object'; continue; }
			self::strictKeys($b, ['blockId', 'kind', 'indent', 'runs', 'icon', 'collapsed'], $bp, $errors);
			if (!is_string($b['blockId'] ?? null) || $b['blockId'] === '') $errors[] = $bp . '.blockId: required';
			// Consumers MUST degrade unknown kinds to 'paragraph' rather than
			// rejecting (additive enum — companion clients may lag behind).
			if (!in_array($b['kind'] ?? null, ['paragraph', 'heading1', 'heading2', 'heading3', 'bulletItem', 'orderedItem', 'quote', 'callout', 'toggle'], true)) {
				$errors[] = $bp . '.kind: invalid';
			}
			if (!is_int($b['indent'] ?? null) || $b['indent'] < 0 || $b['indent'] > 8) $errors[] = $bp . '.indent: 0..8';
			if (array_key_exists('icon', $b) && (!is_string($b['icon']) || self::cpLen($b['icon']) > 8)) $errors[] = $bp . '.icon: string max 8 codepoints';
			if (array_key_exists('collapsed', $b) && !is_bool($b['collapsed'])) $errors[] = $bp . '.collapsed: must be boolean';
			self::validateRuns($b['runs'] ?? null, $bp . '.runs', $errors, $counter);
		}
	}

	/** @param list<string> $errors */
	private static function validateChecklist(mixed $v, string $path, array &$errors, int &$counter): void {
		if (!is_array($v) || !array_is_list($v)) { $errors[] = $path . ': must be array'; return; }
		foreach ($v as $i => $it) {
			$ip = $path . '[' . $i . ']';
			if (!self::isObject($it)) { $errors[] = $ip . ': must be object'; continue; }
			self::strictKeys($it, ['blockId', 'indent', 'checked', 'runs'], $ip, $errors);
			if (!is_string($it['blockId'] ?? null) || $it['blockId'] === '') $errors[] = $ip . '.blockId: required';
			if (!is_int($it['indent'] ?? null) || $it['indent'] < 0 || $it['indent'] > 8) $errors[] = $ip . '.indent: 0..8';
			if (!is_bool($it['checked'] ?? null)) $errors[] = $ip . '.checked: must be boolean';
			self::validateRuns($it['runs'] ?? null, $ip . '.runs', $errors, $counter);
		}
	}

	/** @param list<string> $errors */
	private static function validateTable(mixed $v, string $path, array &$errors, int &$counter): void {
		if (!self::isObject($v)) { $errors[] = $path . ': must be object'; return; }
		self::strictKeys($v, ['rows', 'cols', 'headerRow', 'cells'], $path, $errors);
		$rows = $v['rows'] ?? null;
		$cols = $v['cols'] ?? null;
		if (!is_int($rows) || $rows < 1 || $rows > self::MAX_TABLE_ROWS) $errors[] = $path . '.rows: 1..' . self::MAX_TABLE_ROWS;
		if (!is_int($cols) || $cols < 1 || $cols > self::MAX_TABLE_COLS) $errors[] = $path . '.cols: 1..' . self::MAX_TABLE_COLS;
		if (!is_bool($v['headerRow'] ?? null)) $errors[] = $path . '.headerRow: must be boolean';
		$cells = $v['cells'] ?? null;
		if (!is_array($cells) || !array_is_list($cells)) { $errors[] = $path . '.cells: must be array'; return; }
		if (is_int($rows) && count($cells) !== $rows) $errors[] = $path . '.cells: must have ' . $rows . ' rows';
		foreach ($cells as $r => $row) {
			$rp = $path . '.cells[' . $r . ']';
			if (!is_array($row) || !array_is_list($row)) { $errors[] = $rp . ': must be array'; continue; }
			if (is_int($cols) && count($row) !== $cols) $errors[] = $rp . ': must have ' . $cols . ' cells';
			foreach ($row as $c => $cell) {
				$cp = $rp . '[' . $c . ']';
				if (!self::isObject($cell)) { $errors[] = $cp . ': must be object'; continue; }
				self::strictKeys($cell, ['cellId', 'blocks'], $cp, $errors);
				if (!is_string($cell['cellId'] ?? null) || $cell['cellId'] === '') $errors[] = $cp . '.cellId: required';
				self::validateTextBlocks($cell['blocks'] ?? null, $cp . '.blocks', $errors, $counter);
			}
		}
	}

	/** @param list<string> $errors */
	private static function validateInk(mixed $v, string $path, array &$errors): int {
		if (!self::isObject($v)) { $errors[] = $path . ': must be object'; return 0; }
		self::strictKeys($v, ['strokes'], $path, $errors);
		$strokes = $v['strokes'] ?? null;
		if (!is_array($strokes) || !array_is_list($strokes)) { $errors[] = $path . '.strokes: must be array'; return 0; }
		foreach ($strokes as $i => $s) {
			$sp = $path . '.strokes[' . $i . ']';
			if (!self::isObject($s)) { $errors[] = $sp . ': must be object'; continue; }
			self::strictKeys($s, ['strokeId', 'tool', 'color', 'width', 'opacity', 'points'], $sp, $errors);
			if (!is_string($s['strokeId'] ?? null) || $s['strokeId'] === '') $errors[] = $sp . '.strokeId: required';
			if (!in_array($s['tool'] ?? null, ['pen', 'highlighter'], true)) $errors[] = $sp . '.tool: pen|highlighter';
			if (!is_string($s['color'] ?? null) || !preg_match(self::HEX_RE, $s['color'])) $errors[] = $sp . '.color: #RRGGBB or #RRGGBBAA';
			if (!self::isNum($s['width'] ?? null) || $s['width'] <= 0 || $s['width'] > 100) $errors[] = $sp . '.width: >0..100';
			if (!self::isNum($s['opacity'] ?? null) || $s['opacity'] < 0 || $s['opacity'] > 1) $errors[] = $sp . '.opacity: 0..1';
			$points = $s['points'] ?? null;
			if (!is_array($points) || !array_is_list($points)) { $errors[] = $sp . '.points: must be array'; continue; }
			if (count($points) > self::MAX_STROKE_POINTS) $errors[] = $sp . '.points: max ' . self::MAX_STROKE_POINTS;
			foreach ($points as $p => $pt) {
				$pp = $sp . '.points[' . $p . ']';
				if (!is_array($pt) || !array_is_list($pt) || count($pt) !== 6) { $errors[] = $pp . ': [x,y,pressure,tiltX,tiltY,t] required'; continue; }
				$ok = true;
				foreach ($pt as $n) if (!self::isNum($n)) { $ok = false; break; }
				if (!$ok) { $errors[] = $pp . ': all point values must be finite numbers'; continue; }
				if (abs($pt[0]) > 1e6 || abs($pt[1]) > 1e6) $errors[] = $pp . ': x/y within ±1e6';
				if ($pt[2] < 0 || $pt[2] > 1) $errors[] = $pp . ': pressure 0..1';
				if ($pt[3] < -90 || $pt[3] > 90 || $pt[4] < -90 || $pt[4] > 90) $errors[] = $pp . ': tilt -90..90';
				if ($pt[5] < 0) $errors[] = $pp . ': t must be >= 0';
			}
		}
		return count($strokes);
	}

	/** @param list<string> $errors */
	private static function validateShape(mixed $v, string $path, array &$errors): void {
		if (!self::isObject($v)) { $errors[] = $path . ': must be object'; return; }
		self::strictKeys($v, ['shapeKind', 'strokeColor', 'fillColor', 'strokeWidth', 'opacity'], $path, $errors);
		if (!in_array($v['shapeKind'] ?? null, ['line', 'arrow', 'rectangle', 'ellipse'], true)) $errors[] = $path . '.shapeKind: line|arrow|rectangle|ellipse';
		if (!is_string($v['strokeColor'] ?? null) || !preg_match(self::HEX_RE, $v['strokeColor'])) $errors[] = $path . '.strokeColor: #RRGGBB or #RRGGBBAA';
		if (!(($v['fillColor'] ?? null) === null || (is_string($v['fillColor'] ?? null) && preg_match(self::HEX_RE, $v['fillColor'])))) $errors[] = $path . '.fillColor: null or hex color';
		if (!self::isNum($v['strokeWidth'] ?? null) || $v['strokeWidth'] <= 0 || $v['strokeWidth'] > 100) $errors[] = $path . '.strokeWidth: >0..100';
		if (!self::isNum($v['opacity'] ?? null) || $v['opacity'] < 0 || $v['opacity'] > 1) $errors[] = $path . '.opacity: 0..1';
	}

	/** @param list<string> $errors */
	/** WB-06 frame colours reuse the notebook palette names (NC theme vars in CSS). */
	private const FRAME_COLORS = ['none', 'red', 'orange', 'yellow', 'green', 'blue', 'purple', 'pink', 'gray'];
	private const CONNECTOR_ANCHORS = ['top', 'right', 'bottom', 'left'];

	private static function validateFrame(mixed $v, string $path, array &$errors): void {
		if (!self::isObject($v)) { $errors[] = $path . ': must be object'; return; }
		self::strictKeys($v, ['title', 'color'], $path, $errors);
		self::checkText($v['title'] ?? null, $path . '.title', $errors, null, 120, true);
		if (!in_array($v['color'] ?? null, self::FRAME_COLORS, true)) $errors[] = $path . '.color: none|red|orange|yellow|green|blue|purple|pink|gray';
	}

	private static function validateConnector(mixed $v, string $path, array &$errors): void {
		if (!self::isObject($v)) { $errors[] = $path . ': must be object'; return; }
		self::strictKeys($v, ['fromUuid', 'toUuid', 'fromAnchor', 'toAnchor', 'color', 'width'], $path, $errors);
		foreach (['fromUuid', 'toUuid'] as $k) {
			if (!is_string($v[$k] ?? null) || !preg_match(self::UUID_RE, $v[$k])) $errors[] = $path . '.' . $k . ': uuid required';
		}
		if (isset($v['fromUuid'], $v['toUuid']) && is_string($v['fromUuid']) && is_string($v['toUuid'])
			&& strtolower($v['fromUuid']) === strtolower($v['toUuid'])) {
			$errors[] = $path . ': fromUuid and toUuid must differ';
		}
		foreach (['fromAnchor', 'toAnchor'] as $k) {
			if (!in_array($v[$k] ?? null, self::CONNECTOR_ANCHORS, true)) $errors[] = $path . '.' . $k . ': top|right|bottom|left';
		}
		if (!is_string($v['color'] ?? null) || !preg_match(self::HEX_RE, $v['color'])) $errors[] = $path . '.color: #RRGGBB or #RRGGBBAA';
		if (!self::isNum($v['width'] ?? null) || $v['width'] <= 0 || $v['width'] > 100) $errors[] = $path . '.width: >0..100';
	}

	private static function validateRefCard(mixed $v, string $path, array &$errors): void {
		if (!self::isObject($v)) { $errors[] = $path . ': must be object'; return; }
		self::strictKeys($v, ['cardType', 'foreignId', 'displayLabel', 'urlSnapshot', 'linkedAt', 'linkedBy', 'unavailable'], $path, $errors);
		foreach (['cardType', 'foreignId', 'displayLabel', 'urlSnapshot', 'linkedAt', 'linkedBy'] as $k) {
			if (!is_string($v[$k] ?? null)) { $errors[] = $path . '.' . $k . ': must be string'; continue; }
			if ($k === 'displayLabel') {
				if ($v[$k] !== self::nfc($v[$k])) $errors[] = $path . '.displayLabel: must be NFC';
				if (self::rawHtml($v[$k])) $errors[] = $path . '.displayLabel: raw HTML/script is not allowed';
			}
			if ($k === 'urlSnapshot' && $v[$k] !== '' && !str_starts_with($v[$k], '/')) $errors[] = $path . '.urlSnapshot: relative URL required';
		}
		if (array_key_exists('unavailable', $v) && !is_bool($v['unavailable'])) $errors[] = $path . '.unavailable: must be boolean';
	}

	/** @param list<string> $errors */
	private static function validateAttachmentChoice(array $v, string $path, array &$errors): void {
		$embedded = array_key_exists('embeddedAttachmentId', $v);
		$linked = array_key_exists('linkedFileId', $v);
		if ($embedded === $linked) $errors[] = $path . ': exactly one of embeddedAttachmentId or linkedFileId is required';
		if ($embedded && (!is_string($v['embeddedAttachmentId']) || !preg_match(self::UUID_RE, $v['embeddedAttachmentId']))) {
			$errors[] = $path . '.embeddedAttachmentId: uuid required';
		}
		if ($linked) {
			$id = $v['linkedFileId'];
			if (!((is_string($id) && $id !== '') || (is_int($id) && $id > 0))) $errors[] = $path . '.linkedFileId: file id required';
		}
	}

	/** @param list<string> $errors */
	private static function validateImage(mixed $v, string $path, array &$errors): void {
		if (!self::isObject($v)) { $errors[] = $path . ': must be object'; return; }
		self::strictKeys($v, ['embeddedAttachmentId', 'linkedFileId', 'altText', 'decorative', 'crop', 'originalWidth', 'originalHeight'], $path, $errors);
		self::validateAttachmentChoice($v, $path, $errors);
		if (!is_string($v['altText'] ?? null)) $errors[] = $path . '.altText: must be string';
		else {
			if ($v['altText'] !== self::nfc($v['altText'])) $errors[] = $path . '.altText: must be NFC';
			if (self::rawHtml($v['altText'])) $errors[] = $path . '.altText: raw HTML/script is not allowed';
		}
		if (!is_bool($v['decorative'] ?? null)) $errors[] = $path . '.decorative: must be boolean';
		if (array_key_exists('crop', $v)) {
			if (!self::isObject($v['crop'])) $errors[] = $path . '.crop: must be object';
			else {
				self::strictKeys($v['crop'], ['x', 'y', 'w', 'h'], $path . '.crop', $errors);
				foreach (['x', 'y', 'w', 'h'] as $k) if (!self::isNum($v['crop'][$k] ?? null)) $errors[] = $path . '.crop.' . $k . ': must be finite number';
				if (self::isNum($v['crop']['w'] ?? null) && $v['crop']['w'] <= 0) $errors[] = $path . '.crop.w: must be > 0';
				if (self::isNum($v['crop']['h'] ?? null) && $v['crop']['h'] <= 0) $errors[] = $path . '.crop.h: must be > 0';
			}
		}
		foreach (['originalWidth', 'originalHeight'] as $k) {
			if (array_key_exists($k, $v) && (!is_int($v[$k]) || $v[$k] <= 0)) $errors[] = $path . '.' . $k . ': positive integer';
		}
	}

	/** @param list<string> $errors */
	private static function validateFile(mixed $v, string $path, array &$errors): void {
		if (!self::isObject($v)) { $errors[] = $path . ': must be object'; return; }
		self::strictKeys($v, ['embeddedAttachmentId', 'linkedFileId', 'displayName', 'mime', 'sizeBytes', 'previewKind'], $path, $errors);
		self::validateAttachmentChoice($v, $path, $errors);
		self::checkText($v['displayName'] ?? null, $path . '.displayName', $errors, 1, 512, true);
		self::checkText($v['mime'] ?? null, $path . '.mime', $errors, 1, 255);
		if (!is_int($v['sizeBytes'] ?? null) || $v['sizeBytes'] < 0) $errors[] = $path . '.sizeBytes: non-negative integer';
		if (!in_array($v['previewKind'] ?? null, ['none', 'pdf', 'text', 'csv'], true)) $errors[] = $path . '.previewKind: none|pdf|text|csv';
	}

	/** @param list<string> $errors */
	private static function validateAudio(mixed $v, string $path, array &$errors): void {
		if (!self::isObject($v)) { $errors[] = $path . ': must be object'; return; }
		self::strictKeys($v, ['embeddedAttachmentId', 'linkedFileId', 'durationMs', 'mime', 'waveform', 'transcript', 'transcriptGenerated'], $path, $errors);
		self::validateAttachmentChoice($v, $path, $errors);
		if (!self::isNum($v['durationMs'] ?? null) || $v['durationMs'] < 0) $errors[] = $path . '.durationMs: non-negative number';
		self::checkText($v['mime'] ?? null, $path . '.mime', $errors, 1, 255);
		if (array_key_exists('waveform', $v)) {
			$wf = $v['waveform'];
			if (!is_array($wf) || !array_is_list($wf)) $errors[] = $path . '.waveform: must be array';
			else {
				if (count($wf) > self::MAX_WAVEFORM_POINTS) $errors[] = $path . '.waveform: max ' . self::MAX_WAVEFORM_POINTS;
				foreach ($wf as $i => $a) {
					if (!self::isNum($a) || $a < 0 || $a > 1) $errors[] = $path . '.waveform[' . $i . ']: 0..1';
				}
			}
		}
		if (array_key_exists('transcript', $v)) {
			self::checkText($v['transcript'], $path . '.transcript', $errors, null, self::MAX_TEXT_CODEPOINTS, true);
		}
		if (array_key_exists('transcriptGenerated', $v) && !is_bool($v['transcriptGenerated'])) {
			$errors[] = $path . '.transcriptGenerated: must be boolean';
		}
	}

	private static function isNum(mixed $v): bool {
		return is_int($v) || is_float($v);
	}

	/** @param list<string> $errors */
	private static function validateObject(mixed $o, string $path, array &$errors, int &$strokeCounter): void {
		if (!self::isObject($o)) { $errors[] = $path . ': must be object'; return; }
		self::strictKeys($o, ['uuid', 'type', 'x', 'y', 'w', 'h', 'rotation', 'z', 'createdBy', 'updatedBy', 'createdAt', 'updatedAt', 'deleted', 'conflictOf', 'conflictBatchUuid', 'data'], $path, $errors);
		if (!is_string($o['uuid'] ?? null) || !preg_match(self::UUID_RE, $o['uuid'])) $errors[] = $path . '.uuid: must be a v4/v7 uuid';
		if (!in_array($o['type'] ?? null, ['text', 'checklist', 'table', 'ink', 'shape', 'image', 'file', 'audio', 'refcard', 'frame', 'connector'], true)) $errors[] = $path . '.type: invalid';
		foreach (['x', 'y'] as $k) {
			if (!self::isNum($o[$k] ?? null) || !is_finite((float)$o[$k]) || abs((float)$o[$k]) > 1e6) $errors[] = $path . '.' . $k . ': finite number within ±1e6';
		}
		foreach (['w', 'h'] as $k) {
			if (!self::isNum($o[$k] ?? null) || !is_finite((float)$o[$k]) || $o[$k] < 1 || $o[$k] > 20000) $errors[] = $path . '.' . $k . ': 1..20000';
		}
		if (!self::isNum($o['rotation'] ?? null) || !is_finite((float)$o['rotation']) || $o['rotation'] < -360 || $o['rotation'] > 360) $errors[] = $path . '.rotation: -360..360';
		if (!is_int($o['z'] ?? null) || $o['z'] < 0 || $o['z'] > 10000) $errors[] = $path . '.z: integer 0..10000';
		foreach (['createdAt', 'updatedAt'] as $k) {
			if (!is_string($o[$k] ?? null) || !preg_match(self::ISO_UTC_RE, $o[$k])) $errors[] = $path . '.' . $k . ': ISO-8601 UTC timestamp';
		}
		foreach (['createdBy', 'updatedBy'] as $k) {
			if (!is_string($o[$k] ?? null) || $o[$k] === '' || self::cpLen($o[$k]) > 64) $errors[] = $path . '.' . $k . ': 1..64 characters required';
		}
		if (array_key_exists('deleted', $o) && !is_bool($o['deleted'])) $errors[] = $path . '.deleted: must be boolean';
		foreach (['conflictOf', 'conflictBatchUuid'] as $k) {
			if (array_key_exists($k, $o) && (!is_string($o[$k]) || !preg_match(self::UUID_RE, $o[$k]))) $errors[] = $path . '.' . $k . ': uuid required';
		}
		$data = $o['data'] ?? null;
		if (!self::isObject($data)) { $errors[] = $path . '.data: must be object'; return; }

		$counter = 0;
		switch ($o['type'] ?? null) {
			case 'text':
				self::strictKeys($data, ['blocks'], $path . '.data', $errors);
				self::validateTextBlocks($data['blocks'] ?? null, $path . '.data.blocks', $errors, $counter);
				break;
			case 'checklist':
				self::strictKeys($data, ['items'], $path . '.data', $errors);
				self::validateChecklist($data['items'] ?? null, $path . '.data.items', $errors, $counter);
				break;
			case 'table':
				self::validateTable($data, $path . '.data', $errors, $counter);
				break;
			case 'ink':
				$strokeCounter += self::validateInk($data, $path . '.data', $errors);
				break;
			case 'shape':
				self::validateShape($data, $path . '.data', $errors);
				break;
			case 'image':
				self::validateImage($data, $path . '.data', $errors);
				break;
			case 'file':
				self::validateFile($data, $path . '.data', $errors);
				break;
			case 'audio':
				self::validateAudio($data, $path . '.data', $errors);
				break;
			case 'refcard':
				self::validateRefCard($data, $path . '.data', $errors);
				break;
			case 'frame':
				self::validateFrame($data, $path . '.data', $errors);
				break;
			case 'connector':
				self::validateConnector($data, $path . '.data', $errors);
				break;
		}
		if ($counter > self::MAX_TEXT_CODEPOINTS) $errors[] = $path . '.data: text exceeds ' . self::MAX_TEXT_CODEPOINTS . ' codepoints';
	}

	private static function normalizeValue(mixed $v): mixed {
		if (is_string($v)) return self::cleanText($v);
		if (is_array($v)) {
			$out = [];
			foreach ($v as $k => $vv) $out[$k] = self::normalizeValue($vv);
			return $out;
		}
		if (is_float($v) && is_finite($v) && floor($v) === $v && abs($v) < 9007199254740991) {
			return (int)$v;
		}
		return $v;
	}

	public static function normalizeDocument(array $doc): array {
		$d = self::normalizeValue($doc);
		if (isset($d['page']) && is_array($d['page'])) {
			if (is_string($d['page']['title'] ?? null)) {
				$d['page']['title'] = trim(self::cleanText($d['page']['title']));
			}
			if (is_array($d['page']['tags'] ?? null) && array_is_list($d['page']['tags'])) {
				$seen = [];
				$out = [];
				foreach ($d['page']['tags'] as $raw) {
					$t = trim(self::cleanText((string)$raw));
					$k = self::casefold($t);
					if ($t === '' || isset($seen[$k])) continue;
					$seen[$k] = true;
					$out[] = $t;
				}
				$d['page']['tags'] = $out;
			}
			if (self::isObject($d['page']['properties'] ?? null)) {
				$props = [];
				foreach ($d['page']['properties'] as $k => $val) {
					$props[$k] = is_string($val) ? self::cleanText($val) : $val;
				}
				$d['page']['properties'] = $props;
			}
		}
		return $d;
	}

	public static function canonicalizeDocument(array $doc): string {
		return self::canon($doc, null);
	}

	private static function canon(mixed $v, ?string $parentKey): string {
		if ($v === null) return 'null';
		if ($v === true) return 'true';
		if ($v === false) return 'false';
		if (is_int($v)) return (string)$v;
		if (is_float($v)) {
			if (is_finite($v) && floor($v) === $v && abs($v) < 9007199254740991) return (string)(int)$v;
			return (string)json_encode($v, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);
		}
		if (is_string($v)) return (string)json_encode($v, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);
		if (is_array($v)) {
			if (array_is_list($v)) {
				if ($v === []) {
					return in_array($parentKey, ['properties', 'marks'], true) ? '{}' : '[]';
				}
				$parts = [];
				foreach ($v as $vv) $parts[] = self::canon($vv, $parentKey);
				return '[' . implode(',', $parts) . ']';
			}
			ksort($v);
			$parts = [];
			foreach ($v as $k => $vv) {
				$parts[] = self::canon((string)$k, null) . ':' . self::canon($vv, (string)$k);
			}
			return '{' . implode(',', $parts) . '}';
		}
		return 'null';
	}

	public static function extractPlainText(array $doc): string {
		$parts = [];
		$p = $doc['page'] ?? [];
		if (is_string($p['title'] ?? null)) $parts[] = $p['title'];
		foreach (($p['tags'] ?? []) as $t) if (is_string($t)) $parts[] = $t;
		foreach (($p['properties'] ?? []) as $k => $v) { $parts[] = (string)$k; $parts[] = (string)$v; }
		foreach (($p['objects'] ?? []) as $o) {
			if (!is_array($o) || ($o['deleted'] ?? false) === true) continue;
			$d = $o['data'] ?? [];
			$type = $o['type'] ?? null;
			if ($type === 'text') {
				foreach (($d['blocks'] ?? []) as $b) foreach (($b['runs'] ?? []) as $r) if (is_string($r['text'] ?? null)) $parts[] = $r['text'];
			} elseif ($type === 'checklist') {
				foreach (($d['items'] ?? []) as $it) foreach (($it['runs'] ?? []) as $r) if (is_string($r['text'] ?? null)) $parts[] = $r['text'];
			} elseif ($type === 'table') {
				foreach (($d['cells'] ?? []) as $row) foreach (($row ?? []) as $cell) foreach (($cell['blocks'] ?? []) as $b) foreach (($b['runs'] ?? []) as $r) if (is_string($r['text'] ?? null)) $parts[] = $r['text'];
			} elseif ($type === 'image' && is_string($d['altText'] ?? null)) {
				$parts[] = $d['altText'];
			} elseif ($type === 'file' && is_string($d['displayName'] ?? null)) {
				$parts[] = $d['displayName'];
			} elseif ($type === 'audio' && is_string($d['transcript'] ?? null)) {
				$parts[] = $d['transcript'];
			} elseif ($type === 'frame' && is_string($d['title'] ?? null) && $d['title'] !== '') {
				$parts[] = $d['title'];
			}
		}
		$parts = array_values(array_filter($parts, static fn($p) => $p !== ''));
		return implode("\n", $parts);
	}

	/** @return list<array{type:string,target:string,sourceBlockId?:string,snippet?:string}> */
	public static function extractReferences(array $doc): array {
		$refs = [];
		$push = static function (string $type, string $target, ?string $blockId = null, ?string $snippet = null) use (&$refs): void {
			if ($target === '') return;
			$ref = ['type' => $type, 'target' => $target];
			if ($blockId !== null) $ref['sourceBlockId'] = $blockId;
			if ($snippet !== null) $ref['snippet'] = $snippet;
			$refs[] = $ref;
		};
		$scan = static function (array $runs, ?string $blockId) use ($push): void {
			foreach ($runs as $r) {
				$href = $r['link']['href'] ?? null;
				if (is_string($href) && str_starts_with($href, 'memocheck:page/')) {
					$push('page', substr($href, strlen('memocheck:page/')), $blockId, mb_substr((string)($r['text'] ?? ''), 0, 120));
				}
			}
		};
		foreach (($doc['page']['objects'] ?? []) as $o) {
			if (!is_array($o) || ($o['deleted'] ?? false) === true) continue;
			$d = $o['data'] ?? [];
			if (($o['type'] ?? null) === 'text') {
				foreach (($d['blocks'] ?? []) as $b) $scan($b['runs'] ?? [], is_string($b['blockId'] ?? null) ? $b['blockId'] : null);
			} elseif (($o['type'] ?? null) === 'checklist') {
				foreach (($d['items'] ?? []) as $it) $scan($it['runs'] ?? [], is_string($it['blockId'] ?? null) ? $it['blockId'] : null);
			} elseif (($o['type'] ?? null) === 'table') {
				foreach (($d['cells'] ?? []) as $row) foreach (($row ?? []) as $cell) foreach (($cell['blocks'] ?? []) as $b) $scan($b['runs'] ?? [], is_string($b['blockId'] ?? null) ? $b['blockId'] : null);
			}
			if (in_array($o['type'] ?? null, ['image', 'file', 'audio'], true)) {
				if (is_string($d['embeddedAttachmentId'] ?? null) && $d['embeddedAttachmentId'] !== '') $push('attachment', $d['embeddedAttachmentId']);
				if (($d['linkedFileId'] ?? null) !== null && ($d['linkedFileId'] ?? null) !== '') $push('file', (string)$d['linkedFileId']);
			}
		}
		return $refs;
	}

	/** @return array{ok:bool,value?:array,errors?:list<string>} */
	public static function migrateDocument(mixed $doc): array {
		if (!is_array($doc) || array_is_list($doc)) return ['ok' => false, 'errors' => ['document: must be object']];
		if (($doc['format'] ?? null) !== self::FORMAT) return ['ok' => false, 'errors' => ['format: unsupported']];
		if (($doc['version'] ?? null) !== self::VERSION) return ['ok' => false, 'errors' => ['version: unsupported ' . (string)($doc['version'] ?? '')]];
		return self::validateDocument($doc);
	}

	/** @return array<string,mixed> */
	public static function createObject(string $type, string $uuid, string $now, string $actor = 'system', array $opts = []): array {
		$blockId = (string)($opts['blockId'] ?? (substr(str_replace('-', '', $uuid), 0, 16) . 'b1'));
		$o = [
			'uuid' => $uuid, 'type' => $type,
			'x' => $opts['x'] ?? 40, 'y' => $opts['y'] ?? 40,
			'w' => $opts['w'] ?? 320, 'h' => $opts['h'] ?? 120,
			'rotation' => 0, 'z' => $opts['z'] ?? 0,
			'createdBy' => $actor, 'updatedBy' => $actor,
			'createdAt' => $now, 'updatedAt' => $now,
			'deleted' => false,
			'data' => [],
		];
		switch ($type) {
			case 'text':
				$o['h'] = $opts['h'] ?? 80;
				$o['data'] = ['blocks' => [['blockId' => $blockId, 'kind' => 'paragraph', 'indent' => 0, 'runs' => [['text' => '', 'marks' => []]]]]];
				break;
			case 'checklist':
				$o['h'] = $opts['h'] ?? 80;
				$o['data'] = ['items' => [['blockId' => $blockId, 'indent' => 0, 'checked' => false, 'runs' => [['text' => '', 'marks' => []]]]]];
				break;
			case 'table':
				$o['w'] = $opts['w'] ?? 420; $o['h'] = $opts['h'] ?? 120;
				$cell = static fn(string $id): array => ['cellId' => $id, 'blocks' => [['blockId' => $id . 'b', 'kind' => 'paragraph', 'indent' => 0, 'runs' => [['text' => '', 'marks' => []]]]]];
				$o['data'] = ['rows' => 2, 'cols' => 2, 'headerRow' => true, 'cells' => [[$cell($blockId . 'c00'), $cell($blockId . 'c01')], [$cell($blockId . 'c10'), $cell($blockId . 'c11')]]];
				break;
			case 'ink':
				$o['w'] = $opts['w'] ?? 400; $o['h'] = $opts['h'] ?? 240;
				$o['data'] = ['strokes' => []];
				break;
			case 'shape':
				$o['w'] = $opts['w'] ?? 180; $o['h'] = $opts['h'] ?? 120;
				$o['data'] = ['shapeKind' => 'rectangle', 'strokeColor' => '#222222', 'fillColor' => null, 'strokeWidth' => 2, 'opacity' => 1];
				break;
			case 'image':
				$o['w'] = $opts['w'] ?? 320; $o['h'] = $opts['h'] ?? 240;
				$o['data'] = ['embeddedAttachmentId' => $uuid, 'altText' => '', 'decorative' => false];
				break;
			case 'file':
				$o['h'] = $opts['h'] ?? 80;
				$o['data'] = ['embeddedAttachmentId' => $uuid, 'displayName' => '', 'mime' => 'application/octet-stream', 'sizeBytes' => 0, 'previewKind' => 'none'];
				break;
			case 'audio':
				$o['w'] = $opts['w'] ?? 360; $o['h'] = $opts['h'] ?? 100;
				$o['data'] = ['embeddedAttachmentId' => $uuid, 'durationMs' => 0, 'mime' => 'audio/mp4'];
				break;
			case 'refcard':
				$o['w'] = $opts['w'] ?? 280; $o['h'] = $opts['h'] ?? 72;
				$o['data'] = ['cardType' => '', 'foreignId' => '', 'displayLabel' => '', 'urlSnapshot' => '', 'linkedAt' => $serverNow ?? '', 'linkedBy' => ''];
				break;
			case 'frame':
				$o['w'] = $opts['w'] ?? 360; $o['h'] = $opts['h'] ?? 260;
				$frameColor = $opts['color'] ?? 'blue';
				$o['data'] = ['title' => (string)($opts['title'] ?? ''), 'color' => in_array($frameColor, self::FRAME_COLORS, true) ? $frameColor : 'blue'];
				break;
			case 'connector':
				$o['w'] = $opts['w'] ?? 2; $o['h'] = $opts['h'] ?? 2;
				$o['data'] = [
					'fromUuid' => (string)($opts['fromUuid'] ?? '00000000-0000-4000-8000-000000000000'),
					'toUuid' => (string)($opts['toUuid'] ?? '00000000-0000-4000-8000-000000000001'),
					'fromAnchor' => in_array($opts['fromAnchor'] ?? null, self::CONNECTOR_ANCHORS, true) ? $opts['fromAnchor'] : 'right',
					'toAnchor' => in_array($opts['toAnchor'] ?? null, self::CONNECTOR_ANCHORS, true) ? $opts['toAnchor'] : 'left',
					'color' => (is_string($opts['color'] ?? null) && preg_match(self::HEX_RE, $opts['color'])) ? $opts['color'] : '#222222',
					'width' => (isset($opts['width']) && is_numeric($opts['width']) && $opts['width'] > 0 && $opts['width'] <= 100) ? ($opts['width'] + 0) : 2,
				];
				break;
		}
		return $o;
	}

	/** @return array{ok:bool,value?:array,errors?:list<string>} */
	public static function applyOperation(array $doc, array $op, ?string $serverNow = null): array {
		if (($op['opUuid'] ?? null) === null || !is_string($op['opUuid']) || $op['opUuid'] === '') {
			return ['ok' => false, 'errors' => ['op.opUuid: required']];
		}
		if (!is_string($op['type'] ?? null) || $op['type'] === '') {
			return ['ok' => false, 'errors' => ['op.type: required']];
		}
		$next = $doc;
		$now = $serverNow ?? (is_string($op['occurredAt'] ?? null) ? $op['occurredAt'] : gmdate('Y-m-d\TH:i:s\Z'));
		$actor = is_string($op['actorUid'] ?? null) && $op['actorUid'] !== '' ? $op['actorUid'] : 'system';
		$idx = static function (array $d, string $uuid): ?int {
			foreach (($d['page']['objects'] ?? []) as $i => $o) if (($o['uuid'] ?? null) === $uuid) return $i;
			return null;
		};
		$stamp = static function (array &$o) use ($now, $actor): void { $o['updatedAt'] = $now; $o['updatedBy'] = $actor; };
		// WB-07: deleting an endpoint deletes its attached connectors in the
		// same op application (no new op type; idempotent for clients that
		// also stage the connector deletes themselves).
		$cascadeConnectors = static function (array &$d, string $uuid) use ($now, $actor): void {
			$u = strtolower($uuid);
			foreach (($d['page']['objects'] ?? []) as $j => $cand) {
				if (($cand['type'] ?? null) !== 'connector' || ($cand['deleted'] ?? false)) continue;
				$from = strtolower((string)($cand['data']['fromUuid'] ?? ''));
				$to = strtolower((string)($cand['data']['toUuid'] ?? ''));
				if ($from === $u || $to === $u) {
					$d['page']['objects'][$j]['deleted'] = true;
					$d['page']['objects'][$j]['updatedAt'] = $now;
					$d['page']['objects'][$j]['updatedBy'] = $actor;
				}
			}
		};

		switch ($op['type']) {
			case 'page_meta_update':
				if (array_key_exists('title', $op)) {
					if (!is_string($op['title']) || trim($op['title']) === '') return ['ok' => false, 'errors' => ['page_meta_update.title: non-empty string required']];
					$next['page']['title'] = $op['title'];
				}
				if (array_key_exists('tags', $op)) {
					if (!is_array($op['tags'])) return ['ok' => false, 'errors' => ['page_meta_update.tags: array required']];
					$next['page']['tags'] = $op['tags'];
				}
				if (array_key_exists('properties', $op)) {
					if (!self::isObject($op['properties'])) return ['ok' => false, 'errors' => ['page_meta_update.properties: object required']];
					$next['page']['properties'] = $op['properties'];
				}
				if (array_key_exists('canvasBackground', $op)) {
					if (!in_array($op['canvasBackground'], ['blank', 'ruled', 'grid'], true)) return ['ok' => false, 'errors' => ['page_meta_update.canvasBackground: invalid']];
					$next['page']['canvas']['background'] = $op['canvasBackground'];
				}
				$next['page']['updatedAt'] = $now;
				break;
			case 'object_create':
				$obj = $op['object'] ?? null;
				if (!self::isObject($obj)) return ['ok' => false, 'errors' => ['object_create.object: required']];
				if ($idx($next, (string)($obj['uuid'] ?? '')) !== null) return ['ok' => false, 'errors' => ['object_create.object.uuid: duplicate']];
				$obj['createdAt'] = $now;
				$obj['updatedAt'] = $now;
				$obj['createdBy'] = $actor;
				$obj['updatedBy'] = $actor;
				$next['page']['objects'][] = $obj;
				$next['page']['updatedAt'] = $now;
				break;
			case 'object_delete':
				$i = $idx($next, (string)($op['objectUuid'] ?? ''));
				if ($i === null) return ['ok' => false, 'errors' => ['object_delete: object not found']];
				$next['page']['objects'][$i]['deleted'] = true;
				$stamp($next['page']['objects'][$i]);
				$cascadeConnectors($next, (string)($op['objectUuid'] ?? ''));
				$next['page']['updatedAt'] = $now;
				break;
			case 'object_transform':
				$i = $idx($next, (string)($op['objectUuid'] ?? ''));
				if ($i === null) return ['ok' => false, 'errors' => ['object_transform: object not found']];
				$changed = false;
				foreach (['x', 'y', 'w', 'h', 'rotation', 'z'] as $k) {
					if (array_key_exists($k, $op)) { $next['page']['objects'][$i][$k] = $op[$k]; $changed = true; }
				}
				if (!$changed) return ['ok' => false, 'errors' => ['object_transform: at least one geometry field required']];
				$stamp($next['page']['objects'][$i]);
				$next['page']['updatedAt'] = $now;
				break;
			case 'objects_reorder':
				if (!is_array($op['order'] ?? null) || !array_is_list($op['order'])) return ['ok' => false, 'errors' => ['objects_reorder.order: uuid list required']];
				$live = [];
				foreach ($next['page']['objects'] as $o) {
					if (!($o['deleted'] ?? false)) $live[strtolower((string)($o['uuid'] ?? ''))] = $o;
				}
				if (count($op['order']) !== count($live)) return ['ok' => false, 'errors' => ['objects_reorder.order: must list every live object exactly once']];
				$reordered = [];
				foreach ($op['order'] as $ou) {
					$k = strtolower((string)$ou);
					if (!isset($live[$k])) return ['ok' => false, 'errors' => ['objects_reorder.order: unknown or deleted object']];
					$reordered[] = $live[$k];
					unset($live[$k]);
				}
				foreach ($next['page']['objects'] as $o) {
					if ($o['deleted'] ?? false) $reordered[] = $o;
				}
				$next['page']['objects'] = $reordered;
				$next['page']['updatedAt'] = $now;
				break;
			case 'object_payload_update':
				$i = $idx($next, (string)($op['objectUuid'] ?? ''));
				if ($i === null) return ['ok' => false, 'errors' => ['object_payload_update: object not found']];
				if (!self::isObject($op['data'] ?? null)) return ['ok' => false, 'errors' => ['object_payload_update.data: object required']];
				$next['page']['objects'][$i]['data'] = $op['data'];
				$stamp($next['page']['objects'][$i]);
				$next['page']['updatedAt'] = $now;
				break;
			case 'text_blocks_upsert':
				$i = $idx($next, (string)($op['objectUuid'] ?? ''));
				if ($i === null || ($next['page']['objects'][$i]['type'] ?? null) !== 'text') return ['ok' => false, 'errors' => ['text_blocks_upsert: text object not found']];
				if (!is_array($op['blocks'] ?? null)) return ['ok' => false, 'errors' => ['text_blocks_upsert.blocks: array required']];
				$blocks = is_array($next['page']['objects'][$i]['data']['blocks'] ?? null) ? $next['page']['objects'][$i]['data']['blocks'] : [];
				foreach ($op['blocks'] as $nb) {
					$found = false;
					foreach ($blocks as $j => $b) {
						if (($b['blockId'] ?? null) === ($nb['blockId'] ?? null)) { $blocks[$j] = $nb; $found = true; break; }
					}
					if (!$found) $blocks[] = $nb;
				}
				$next['page']['objects'][$i]['data']['blocks'] = $blocks;
				$stamp($next['page']['objects'][$i]);
				$next['page']['updatedAt'] = $now;
				break;
			case 'text_blocks_delete':
				$i = $idx($next, (string)($op['objectUuid'] ?? ''));
				if ($i === null || ($next['page']['objects'][$i]['type'] ?? null) !== 'text') return ['ok' => false, 'errors' => ['text_blocks_delete: text object not found']];
				if (!is_array($op['blockIds'] ?? null)) return ['ok' => false, 'errors' => ['text_blocks_delete.blockIds: array required']];
				$del = array_fill_keys(array_map('strval', $op['blockIds']), true);
				$blocks = [];
				foreach (($next['page']['objects'][$i]['data']['blocks'] ?? []) as $b) if (!isset($del[(string)($b['blockId'] ?? '')])) $blocks[] = $b;
				$next['page']['objects'][$i]['data']['blocks'] = $blocks;
				$stamp($next['page']['objects'][$i]);
				$next['page']['updatedAt'] = $now;
				break;
			case 'ink_stroke_add':
				$i = $idx($next, (string)($op['objectUuid'] ?? ''));
				if ($i === null || ($next['page']['objects'][$i]['type'] ?? null) !== 'ink') return ['ok' => false, 'errors' => ['ink_stroke_add: ink object not found']];
				if (!self::isObject($op['stroke'] ?? null)) return ['ok' => false, 'errors' => ['ink_stroke_add.stroke: object required']];
				$strokes = is_array($next['page']['objects'][$i]['data']['strokes'] ?? null) ? $next['page']['objects'][$i]['data']['strokes'] : [];
				foreach ($strokes as $s) if (($s['strokeId'] ?? null) === ($op['stroke']['strokeId'] ?? null)) return ['ok' => false, 'errors' => ['ink_stroke_add.stroke.strokeId: duplicate']];
				$strokes[] = $op['stroke'];
				$next['page']['objects'][$i]['data']['strokes'] = $strokes;
				$stamp($next['page']['objects'][$i]);
				$next['page']['updatedAt'] = $now;
				break;
			case 'ink_stroke_delete':
				$i = $idx($next, (string)($op['objectUuid'] ?? ''));
				if ($i === null || ($next['page']['objects'][$i]['type'] ?? null) !== 'ink') return ['ok' => false, 'errors' => ['ink_stroke_delete: ink object not found']];
				if (!is_array($op['strokeIds'] ?? null)) return ['ok' => false, 'errors' => ['ink_stroke_delete.strokeIds: array required']];
				$del = array_fill_keys(array_map('strval', $op['strokeIds']), true);
				$strokes = [];
				foreach (($next['page']['objects'][$i]['data']['strokes'] ?? []) as $s) if (!isset($del[(string)($s['strokeId'] ?? '')])) $strokes[] = $s;
				$next['page']['objects'][$i]['data']['strokes'] = $strokes;
				$stamp($next['page']['objects'][$i]);
				$next['page']['updatedAt'] = $now;
				break;
			case 'attachment_bind':
				$i = $idx($next, (string)($op['objectUuid'] ?? ''));
				if ($i === null) return ['ok' => false, 'errors' => ['attachment_bind: object not found']];
				if (!in_array($next['page']['objects'][$i]['type'] ?? null, ['image', 'file', 'audio'], true)) return ['ok' => false, 'errors' => ['attachment_bind: object type does not accept attachments']];
				$mode = $op['mode'] ?? null;
				if ($mode !== 'embed' && $mode !== 'link') return ['ok' => false, 'errors' => ['attachment_bind.mode: embed|link required']];
				if ($mode === 'embed') {
					if (!is_string($op['attachmentId'] ?? null) || $op['attachmentId'] === '') return ['ok' => false, 'errors' => ['attachment_bind.attachmentId: required']];
					$next['page']['objects'][$i]['data']['embeddedAttachmentId'] = $op['attachmentId'];
					unset($next['page']['objects'][$i]['data']['linkedFileId']);
				} else {
					$fid = $op['fileId'] ?? null;
					if (!((is_string($fid) && $fid !== '') || (is_int($fid) && $fid > 0))) return ['ok' => false, 'errors' => ['attachment_bind.fileId: required']];
					$next['page']['objects'][$i]['data']['linkedFileId'] = $fid;
					unset($next['page']['objects'][$i]['data']['embeddedAttachmentId']);
				}
				foreach (['displayName', 'mime', 'altText', 'sizeBytes', 'durationMs', 'previewKind'] as $k) {
					if (array_key_exists($k, $op)) $next['page']['objects'][$i]['data'][$k] = $op[$k];
				}
				$stamp($next['page']['objects'][$i]);
				$next['page']['updatedAt'] = $now;
				break;
			case 'attachment_unbind':
				$i = $idx($next, (string)($op['objectUuid'] ?? ''));
				if ($i === null) return ['ok' => false, 'errors' => ['attachment_unbind: object not found']];
				unset($next['page']['objects'][$i]['data']['embeddedAttachmentId'], $next['page']['objects'][$i]['data']['linkedFileId']);
				$stamp($next['page']['objects'][$i]);
				$next['page']['updatedAt'] = $now;
				break;
			case 'conflict_resolve':
				$i = $idx($next, (string)($op['objectUuid'] ?? ''));
				if ($i === null) return ['ok' => false, 'errors' => ['conflict_resolve: object not found']];
				$resolution = $op['resolution'] ?? null;
				if (!in_array($resolution, ['keepCurrent', 'keepCopy', 'keepBoth'], true)) return ['ok' => false, 'errors' => ['conflict_resolve.resolution: keepCurrent|keepCopy|keepBoth required']];
				if (!is_string($next['page']['objects'][$i]['conflictOf'] ?? null)) return ['ok' => false, 'errors' => ['conflict_resolve: object is not a conflict copy']];
				$originalIdx = $idx($next, $next['page']['objects'][$i]['conflictOf']);
				if ($resolution === 'keepCurrent') {
					$next['page']['objects'][$i]['deleted'] = true;
				} elseif ($resolution === 'keepCopy') {
					if ($originalIdx !== null) {
						$next['page']['objects'][$originalIdx]['deleted'] = true;
						$cascadeConnectors($next, (string)$next['page']['objects'][$i]['conflictOf']);
					}
					unset($next['page']['objects'][$i]['conflictOf'], $next['page']['objects'][$i]['conflictBatchUuid']);
				} else {
					unset($next['page']['objects'][$i]['conflictOf'], $next['page']['objects'][$i]['conflictBatchUuid']);
				}
				$stamp($next['page']['objects'][$i]);
				$next['page']['updatedAt'] = $now;
				break;
			default:
				return ['ok' => false, 'errors' => ['op.type: unsupported ' . $op['type']]];
		}

		$normalized = self::normalizeDocument($next);
		return self::validateDocument($normalized);
	}

	/** @return array{ok:bool,value?:array,errors?:list<string>} */
	public static function applyBatch(array $doc, array $ops, ?string $serverNow = null): array {
		if ($ops === [] || !array_is_list($ops)) return ['ok' => false, 'errors' => ['ops: must be a non-empty array']];
		if (count($ops) > 100) return ['ok' => false, 'errors' => ['ops: max 100 operations per batch']];
		$cur = $doc;
		foreach ($ops as $i => $op) {
			$r = self::applyOperation($cur, $op, $serverNow);
			if (!($r['ok'] ?? false)) {
				return ['ok' => false, 'errors' => array_map(static fn($e) => 'ops[' . $i . '].' . $e, $r['errors'] ?? [])];
			}
			$cur = $r['value'];
		}
		return ['ok' => true, 'value' => $cur];
	}

	/**
	 * Deterministic three-way merge for a stale operation batch (SPEC.md FM-07).
	 *
	 * `$base` is the reconstructed document at the client's base revision,
	 * `$current` is the server canonical document, and `$stale` is the result
	 * of applying the incoming batch to `$base`. Overlapping content is never
	 * discarded: the server keeps the current version and appends the stale
	 * version as a conflict-copy object.
	 *
	 * @return array{ok:bool,value?:array,conflicts?:list<array<string,mixed>>,errors?:list<string>}
	 */
	public static function mergeDocument(array $base, array $current, array $stale, string $serverNow, string $actor = 'system', string $batchUuid = ''): array {
		foreach (['base' => $base, 'current' => $current, 'stale' => $stale] as $label => $doc) {
			if (!self::isObject($doc) || !self::isObject($doc['page'] ?? null)) {
				return ['ok' => false, 'errors' => [$label . ': document object required']];
			}
		}
		if (($base['page']['uuid'] ?? null) !== ($current['page']['uuid'] ?? null)
			|| ($base['page']['uuid'] ?? null) !== ($stale['page']['uuid'] ?? null)) {
			return ['ok' => false, 'errors' => ['page.uuid: documents target different pages']];
		}

		$out = $current;
		/** @var list<array<string,mixed>> $conflicts */
		$conflicts = [];
		$copySeq = 0;

		$bp = $base['page'];
		$cp = $current['page'];
		$sp = $stale['page'];

		$titleConflict = false;
		$title = self::pickScalar($bp['title'] ?? '', $cp['title'] ?? '', $sp['title'] ?? '', $titleConflict);
		$out['page']['title'] = $title;
		if ($titleConflict) {
			$conflicts[] = ['objectUuid' => null, 'conflictUuid' => null, 'type' => 'page_meta', 'field' => 'title', 'reason' => 'overlapping_page_field'];
		}

		$out['page']['tags'] = self::mergeTags($bp['tags'] ?? [], $cp['tags'] ?? [], $sp['tags'] ?? []);
		[$props, $propConflicts] = self::mergeProperties($bp['properties'] ?? [], $cp['properties'] ?? [], $sp['properties'] ?? []);
		$out['page']['properties'] = $props;
		foreach ($propConflicts as $field) {
			$conflicts[] = ['objectUuid' => null, 'conflictUuid' => null, 'type' => 'page_meta', 'field' => $field, 'reason' => 'overlapping_page_field'];
		}

		$bgConflict = false;
		$bg = self::pickScalar($bp['canvas']['background'] ?? 'blank', $cp['canvas']['background'] ?? 'blank', $sp['canvas']['background'] ?? 'blank', $bgConflict);
		$out['page']['canvas']['background'] = $bg;
		if ($bgConflict) {
			$conflicts[] = ['objectUuid' => null, 'conflictUuid' => null, 'type' => 'page_meta', 'field' => 'canvas.background', 'reason' => 'overlapping_page_field'];
		}

		$baseObjects = self::objectMap($bp['objects'] ?? []);
		$currentObjects = self::objectMap($cp['objects'] ?? []);
		$staleObjects = self::objectMap($sp['objects'] ?? []);
		$nextObjects = [];
		$handled = [];

		foreach (($cp['objects'] ?? []) as $obj) {
			$uuid = (string)($obj['uuid'] ?? '');
			$handled[$uuid] = true;
			$b = $baseObjects[$uuid] ?? null;
			$s = $staleObjects[$uuid] ?? null;
			$c = $obj;
			$cDeleted = (bool)($c['deleted'] ?? false);

			if ($s === null) {
				// Current-only object (created locally or already known).
				if ($b === null) {
					$nextObjects[] = $c;
					continue;
				}
				if (self::sameValue($c, $b)) {
					// Stale side deleted a hard-removed object; nothing to keep.
					continue;
				}
				// Incoming hard-delete vs current edit: delete wins, preserve edit.
				if (!$cDeleted) {
					$nextObjects[] = $c;
					self::appendConflictCopy($nextObjects, $c, $uuid, $serverNow, $actor, $batchUuid, $copySeq, 'delete_wins', $conflicts);
				}
				continue;
			}

			$sDeleted = (bool)($s['deleted'] ?? false);

			if (self::sameValue($s, $b)) {
				$nextObjects[] = $c;
				continue;
			}
			if (self::sameValue($c, $b)) {
				$nextObjects[] = $s;
				continue;
			}
			if (self::sameValue($c, $s)) {
				$nextObjects[] = $c;
				continue;
			}

			if ($cDeleted && $sDeleted) {
				$nextObjects[] = $c;
				continue;
			}
			if ($sDeleted) {
				// Delete wins over update.
				$tombstone = $c;
				$tombstone['deleted'] = true;
				$tombstone['updatedAt'] = $serverNow;
				$tombstone['updatedBy'] = $actor;
				$nextObjects[] = $tombstone;
				if (!$cDeleted) {
					self::appendConflictCopy($nextObjects, $c, $uuid, $serverNow, $actor, $batchUuid, $copySeq, 'delete_wins', $conflicts);
				}
				continue;
			}
			if ($cDeleted) {
				// Current delete wins; preserve the incoming edited version.
				$nextObjects[] = $c;
				self::appendConflictCopy($nextObjects, $s, $uuid, $serverNow, $actor, $batchUuid, $copySeq, 'delete_wins', $conflicts);
				continue;
			}

			$conflict = false;
			$merged = self::mergeObject($b, $c, $s, $serverNow, $actor, $conflict);
			$nextObjects[] = $merged;
			if ($conflict) {
				self::appendConflictCopy($nextObjects, $s, $uuid, $serverNow, $actor, $batchUuid, $copySeq, 'overlapping_edit', $conflicts);
			}
		}

		foreach (($sp['objects'] ?? []) as $obj) {
			$uuid = (string)($obj['uuid'] ?? '');
			if (isset($handled[$uuid])) {
				continue;
			}
			$handled[$uuid] = true;
			$b = $baseObjects[$uuid] ?? null;
			if ($b === null) {
				// Incoming-only create. A UUID collision with a current object is
				// handled above through the current map.
				$nextObjects[] = $obj;
				continue;
			}
			// Object was hard-removed from the current document. Delete wins.
			if (!self::sameValue($obj, $b)) {
				self::appendConflictCopy($nextObjects, $obj, $uuid, $serverNow, $actor, $batchUuid, $copySeq, 'delete_wins', $conflicts);
			}
		}

		$out['page']['objects'] = $nextObjects;
		$out['page']['updatedAt'] = $serverNow;
		$out = self::normalizeDocument($out);
		$validation = self::validateDocument($out);
		if (!($validation['ok'] ?? false)) {
			return ['ok' => false, 'errors' => $validation['errors'] ?? []];
		}
		return ['ok' => true, 'value' => $out, 'conflicts' => $conflicts];
	}

	/** @param array<string,mixed> $objects @return array<string,array<string,mixed>> */
	private static function objectMap(array $objects): array {
		$map = [];
		foreach ($objects as $o) {
			if (self::isObject($o) && is_string($o['uuid'] ?? null)) {
				$map[$o['uuid']] = $o;
			}
		}
		return $map;
	}

	private static function pickScalar(mixed $base, mixed $current, mixed $stale, bool &$conflict): mixed {
		if (self::sameValue($stale, $base)) {
			return $current;
		}
		if (self::sameValue($current, $base) || self::sameValue($current, $stale)) {
			return $stale;
		}
		$conflict = true;
		return $current;
	}

	/** @param list<string> $base @param list<string> $current @param list<string> $stale @return list<string> */
	private static function mergeTags(array $base, array $current, array $stale): array {
		if (self::sameValue($stale, $base)) {
			return $current;
		}
		if (self::sameValue($current, $base)) {
			return $stale;
		}
		$out = $current;
		foreach ($stale as $tag) {
			if (!in_array($tag, $out, true)) {
				$out[] = $tag;
			}
		}
		return $out;
	}

	/**
	 * @param array<string,string> $base
	 * @param array<string,string> $current
	 * @param array<string,string> $stale
	 * @return array{0:array<string,string>,1:list<string>}
	 */
	private static function mergeProperties(array $base, array $current, array $stale): array {
		$conflicts = [];
		if (self::sameValue($stale, $base)) {
			return [$current, $conflicts];
		}
		if (self::sameValue($current, $base)) {
			return [$stale, $conflicts];
		}
		$out = $current;
		$keys = [];
		foreach ([$base, $current, $stale] as $map) {
			foreach (array_keys($map) as $k) {
				$keys[(string)$k] = true;
			}
		}
		foreach (array_keys($keys) as $k) {
			$bSet = array_key_exists($k, $base);
			$cSet = array_key_exists($k, $current);
			$sSet = array_key_exists($k, $stale);
			if (!$sSet) {
				if ($cSet && $bSet && !self::sameValue($current[$k], $base[$k])) {
					$conflicts[] = 'properties.' . $k;
				} elseif ($cSet && !$bSet) {
					// Current-only property stays.
				} elseif ($cSet && $bSet && self::sameValue($current[$k], $base[$k])) {
					unset($out[$k]);
				}
				continue;
			}
			if (!$cSet) {
				if ($bSet && self::sameValue($stale[$k], $base[$k])) {
					continue; // current delete wins
				}
				$conflicts[] = 'properties.' . $k;
				continue;
			}
			if (!$bSet) {
				if (self::sameValue($current[$k], $stale[$k])) {
					continue;
				}
				$conflicts[] = 'properties.' . $k;
				continue;
			}
			if (self::sameValue($stale[$k], $base[$k])) {
				continue;
			}
			if (self::sameValue($current[$k], $base[$k]) || self::sameValue($current[$k], $stale[$k])) {
				$out[$k] = $stale[$k];
				continue;
			}
			$conflicts[] = 'properties.' . $k;
		}
		return [$out, $conflicts];
	}

	/**
	 * Field- and block-level object merge. Returns the canonical object version;
	 * `$conflict` signals that the stale object also needs a conflict copy.
	 *
	 * @param array<string,mixed> $base
	 * @param array<string,mixed> $current
	 * @param array<string,mixed> $stale
	 * @return array<string,mixed>
	 */
	private static function mergeObject(array $base, array $current, array $stale, string $serverNow, string $actor, bool &$conflict): array {
		$out = $current;
		foreach (['x', 'y', 'w', 'h', 'rotation', 'z'] as $field) {
			if (!array_key_exists($field, $stale) || !array_key_exists($field, $base)) {
				continue;
			}
			if (self::sameValue($stale[$field], $base[$field])) {
				continue;
			}
			if (!array_key_exists($field, $current) || self::sameValue($current[$field], $base[$field]) || self::sameValue($current[$field], $stale[$field])) {
				$out[$field] = $stale[$field];
				continue;
			}
			$conflict = true;
		}
		if (($current['type'] ?? '') !== ($stale['type'] ?? '')) {
			$conflict = true;
			return $out;
		}
		$type = (string)($current['type'] ?? '');
		$bd = is_array($base['data'] ?? null) ? $base['data'] : [];
		$cd = is_array($current['data'] ?? null) ? $current['data'] : [];
		$sd = is_array($stale['data'] ?? null) ? $stale['data'] : [];
		if ($type === 'text' || $type === 'checklist') {
			$key = $type === 'text' ? 'blocks' : 'items';
			$blockConflict = false;
			$mergedList = self::mergeKeyedList(
				is_array($bd[$key] ?? null) ? $bd[$key] : [],
				is_array($cd[$key] ?? null) ? $cd[$key] : [],
				is_array($sd[$key] ?? null) ? $sd[$key] : [],
				'blockId',
				$blockConflict
			);
			$out['data'][$key] = $mergedList;
			if ($blockConflict) {
				$conflict = true;
			}
		} elseif ($type === 'table') {
			$tableConflict = false;
			foreach (['rows', 'cols', 'headerRow'] as $field) {
				if (!array_key_exists($field, $sd) || !array_key_exists($field, $bd)) {
					continue;
				}
				if (self::sameValue($sd[$field], $bd[$field])) {
					continue;
				}
				if (self::sameValue($cd[$field] ?? null, $bd[$field]) || self::sameValue($cd[$field] ?? null, $sd[$field])) {
					$out['data'][$field] = $sd[$field];
					continue;
				}
				$tableConflict = true;
			}
			$baseCells = is_array($bd['cells'] ?? null) ? $bd['cells'] : [];
			$currentCells = is_array($cd['cells'] ?? null) ? $cd['cells'] : [];
			$staleCells = is_array($sd['cells'] ?? null) ? $sd['cells'] : [];
			$rows = max(count($currentCells), count($staleCells), count($baseCells));
			$cols = 0;
			foreach ([$baseCells, $currentCells, $staleCells] as $grid) {
				foreach ($grid as $row) {
					if (is_array($row)) {
						$cols = max($cols, count($row));
					}
				}
			}
			$mergedCells = [];
			for ($r = 0; $r < $rows; $r++) {
				$mergedRow = [];
				for ($c = 0; $c < $cols; $c++) {
					$bc = $baseCells[$r][$c] ?? null;
					$cc = $currentCells[$r][$c] ?? null;
					$sc = $staleCells[$r][$c] ?? null;
					if (self::sameValue($sc, $bc)) {
						$cell = $cc;
					} elseif ($cc === null || self::sameValue($cc, $bc)) {
						$cell = $sc;
					} elseif (self::sameValue($cc, $sc) || $sc === null) {
						$cell = $cc;
					} else {
						$cell = $cc;
						$cellConflict = false;
						$bBlocks = is_array($bc['blocks'] ?? null) ? $bc['blocks'] : [];
						$cBlocks = is_array($cc['blocks'] ?? null) ? $cc['blocks'] : [];
						$sBlocks = is_array($sc['blocks'] ?? null) ? $sc['blocks'] : [];
						$blocks = self::mergeKeyedList($bBlocks, $cBlocks, $sBlocks, 'blockId', $cellConflict);
						$cell['blocks'] = $blocks;
						if ($cellConflict) {
							$tableConflict = true;
						}
					}
					if (is_array($cell)) {
						$mergedRow[] = $cell;
					}
				}
				if ($mergedRow !== []) {
					$mergedCells[] = $mergedRow;
				}
			}
			$out['data']['cells'] = $mergedCells;
			if ($tableConflict) {
				$conflict = true;
			}
		} else {
			if (!self::sameValue($sd, $bd)) {
				if (self::sameValue($cd, $bd)) {
					$out['data'] = $sd;
				} elseif (!self::sameValue($cd, $sd)) {
					$conflict = true;
				}
			}
		}
		$out['updatedAt'] = $serverNow;
		$out['updatedBy'] = $actor;
		return $out;
	}

	/**
	 * @param list<array<string,mixed>> $base
	 * @param list<array<string,mixed>> $current
	 * @param list<array<string,mixed>> $stale
	 * @return list<array<string,mixed>>
	 */
	private static function mergeKeyedList(array $base, array $current, array $stale, string $key, bool &$conflict): array {
		$b = [];
		$c = [];
		$s = [];
		foreach ($base as $item) if (is_array($item)) $b[(string)($item[$key] ?? '')] = $item;
		foreach ($current as $item) if (is_array($item)) $c[(string)($item[$key] ?? '')] = $item;
		foreach ($stale as $item) if (is_array($item)) $s[(string)($item[$key] ?? '')] = $item;

		$out = [];
		$seen = [];
		foreach ($current as $item) {
			if (!is_array($item)) {
				continue;
			}
			$k = (string)($item[$key] ?? '');
			$seen[$k] = true;
			$bHas = array_key_exists($k, $b);
			$sHas = array_key_exists($k, $s);
			if (!$bHas) {
				if (!$sHas || self::sameValue($item, $s[$k])) {
					$out[] = $item;
				} else {
						$conflict = true;
					$out[] = $item;
				}
				continue;
			}
			if (!$sHas) {
				if (!self::sameValue($item, $b[$k])) {
					$conflict = true;
					$out[] = $item;
				}
				continue;
			}
			if (self::sameValue($s[$k], $b[$k])) {
				$out[] = $item;
				continue;
			}
			if (self::sameValue($item, $b[$k])) {
				$out[] = $s[$k];
				continue;
			}
			if (self::sameValue($item, $s[$k])) {
				$out[] = $item;
				continue;
			}
			$conflict = true;
			$out[] = $item;
		}
		foreach ($stale as $item) {
			if (!is_array($item)) {
				continue;
			}
			$k = (string)($item[$key] ?? '');
			if (isset($seen[$k])) {
				continue;
			}
			$seen[$k] = true;
			if (array_key_exists($k, $b)) {
				if (!self::sameValue($item, $b[$k])) {
					$conflict = true;
				}
				continue;
			}
			$out[] = $item;
		}
		return $out;
	}

	/**
	 * @param list<array<string,mixed>> $objects
	 * @param array<string,mixed> $source
	 * @param list<array<string,mixed>> $conflicts
	 */
	private static function appendConflictCopy(array &$objects, array $source, string $originalUuid, string $now, string $actor, string $batchUuid, int &$seq, string $reason, array &$conflicts): void {
		if ((bool)($source['deleted'] ?? false)) {
			return;
		}
		$seq++;
		$maxZ = 0;
		foreach ($objects as $o) {
			$maxZ = max($maxZ, (int)($o['z'] ?? 0));
		}
		$copy = self::conflictCopy($source, $originalUuid, $now, $actor, $batchUuid, $seq, $maxZ);
		$objects[] = $copy;
		$conflicts[] = [
			'objectUuid' => $originalUuid,
			'conflictUuid' => (string)$copy['uuid'],
			'type' => (string)($source['type'] ?? ''),
			'reason' => $reason,
		];
	}

	/**
	 * Build a deterministic conflict-copy object. Used by the merge path and by
	 * the server's unreconstructable-base quarantine path.
	 *
	 * @param array<string,mixed> $source
	 * @return array<string,mixed>
	 */
	public static function conflictCopy(array $source, string $originalUuid, string $now, string $actor, string $batchUuid, int $seq, int $maxZ = 0): array {
		$copyUuid = self::conflictUuid($originalUuid, $batchUuid, $seq);
		$copy = $source;
		$copy['uuid'] = $copyUuid;
		$copy['conflictOf'] = $originalUuid;
		// Schema requires a UUID when conflictOf is set. Accept non-UUID batch ids
		// by deriving a deterministic UUID so merge/quarantine stays robust.
		if ($batchUuid !== '' && preg_match(self::UUID_RE, $batchUuid)) {
			$copy['conflictBatchUuid'] = $batchUuid;
		} else {
			$copy['conflictBatchUuid'] = self::conflictUuid($originalUuid, $batchUuid !== '' ? $batchUuid : 'batch', $seq + 100000);
		}
		$copy['deleted'] = false;
		foreach (['x', 'y'] as $field) {
			if (array_key_exists($field, $copy) && (is_int($copy[$field]) || is_float($copy[$field]))) {
				$copy[$field] = (float)$copy[$field] + (24.0 * $seq);
			}
		}
		$copy['z'] = min(10000, max(0, $maxZ) + $seq);
		$copy['createdAt'] = $now;
		$copy['updatedAt'] = $now;
		$copy['createdBy'] = $actor;
		$copy['updatedBy'] = $actor;
		return $copy;
	}

	private static function conflictUuid(string $originalUuid, string $batchUuid, int $seq): string {
		$input = $originalUuid . '|' . $batchUuid . '|' . $seq;
		$hex = '';
		foreach ([0x811c9dc5, 0x9e3779b9, 0x85ebca6b, 0xc2b2ae35] as $seed) {
			$hex .= sprintf('%08x', self::stableHash32($input, $seed));
		}
		$variant = dechex((hexdec($hex[16]) & 0x3) + 8);
		return substr($hex, 0, 8) . '-' . substr($hex, 8, 4) . '-4' . substr($hex, 13, 3)
			. '-' . $variant . substr($hex, 17, 3) . '-' . substr($hex, 20, 12);
	}

	private static function stableHash32(string $input, int $seed): int {
		$h = $seed & 0xFFFFFFFF;
		$len = strlen($input);
		for ($i = 0; $i < $len; $i++) {
			$h ^= ord($input[$i]);
			$h = ($h * 16777619) & 0xFFFFFFFF;
		}
		return $h;
	}

	private static function sameValue(mixed $a, mixed $b): bool {
		if (is_array($a) && is_array($b)) {
			if (count($a) !== count($b)) {
				return false;
			}
			if (array_is_list($a) && array_is_list($b)) {
				foreach ($a as $i => $v) {
					if (!self::sameValue($v, $b[$i])) {
						return false;
					}
				}
				return true;
			}
			$ka = array_keys($a);
			$kb = array_keys($b);
			sort($ka, SORT_STRING);
			sort($kb, SORT_STRING);
			if ($ka !== $kb) {
				return false;
			}
			foreach ($a as $k => $v) {
				if (!array_key_exists($k, $b) || !self::sameValue($v, $b[$k])) {
					return false;
				}
			}
			return true;
		}
		return $a === $b;
	}

	/** @return array<string,mixed> */
	public static function newPage(string $uuid, string $title, string $now, string $actor, array $opts = []): array {
		return [
			'format' => self::FORMAT,
			'version' => self::VERSION,
			'page' => [
				'uuid' => $uuid,
				'title' => $title,
				'createdAt' => $now,
				'updatedAt' => $now,
				'tags' => $opts['tags'] ?? [],
				'properties' => $opts['properties'] ?? [],
				'canvas' => ['background' => $opts['background'] ?? 'blank'],
				'objects' => [],
			],
		];
	}
}
