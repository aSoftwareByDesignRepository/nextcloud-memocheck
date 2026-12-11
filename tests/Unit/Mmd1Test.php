<?php

declare(strict_types=1);

namespace OCA\MemoCheck\Tests\Unit;

use OCA\MemoCheck\Document\Mmd1;
use PHPUnit\Framework\TestCase;

/**
 * Pure PHP behaviour for the MMD1 document core (SPEC §FM-02).
 *
 * The identical cases run against the TypeScript reference in
 * `apps/_shared/memocheck-core/tests/mmd1.test.mjs`; `parity.test.mjs`
 * additionally asserts byte-identical canonical output.
 */
final class Mmd1Test extends TestCase {
	private static array $minimal;
	private static array $full;

	public static function setUpBeforeClass(): void {
		$dir = dirname(__DIR__, 3) . '/_shared/memocheck-core/tests/fixtures';
		self::$minimal = json_decode((string)file_get_contents($dir . '/minimal.mmpage.json'), true, 512, JSON_THROW_ON_ERROR);
		self::$full = json_decode((string)file_get_contents($dir . '/full-page.mmpage.json'), true, 512, JSON_THROW_ON_ERROR);
	}

	public function testValidFixturesValidate(): void {
		self::assertTrue(Mmd1::validateDocument(self::$minimal)['ok']);
		self::assertTrue(Mmd1::validateDocument(self::$full)['ok']);
	}

	public function testCanonicalizationIsStableAndKeySorted(): void {
		$a = Mmd1::canonicalizeDocument(self::$full);
		$b = Mmd1::canonicalizeDocument(self::$full);
		self::assertSame($a, $b);
		self::assertStringContainsString('"format":"mmpage"', $a);
		self::assertLessThan(strpos($a, '"title"'), strpos($a, '"createdAt"'));
	}

	public function testNormalizeIsNfcAndCasefoldUnique(): void {
		$doc = self::$minimal;
		$doc['page']['title'] = "Cafe\u{0301}\u{0000}";
		$doc['page']['tags'] = ['  Alpha  ', 'alpha', "B\u{200B}eta"];
		$n = Mmd1::normalizeDocument($doc);
		self::assertSame('Café', $n['page']['title']);
		self::assertSame(['Alpha', 'Beta'], $n['page']['tags']);
	}

	public function testRejectsUnknownFieldsRawHtmlGeometryAndDuplicateTags(): void {
		$unknown = self::$minimal;
		$unknown['page']['extra'] = true;
		self::assertFalse(Mmd1::validateDocument($unknown)['ok']);

		$html = self::$full;
		$html['page']['objects'][0]['data']['blocks'][1]['runs'][0]['text'] = '<script>alert(1)</script>';
		self::assertFalse(Mmd1::validateDocument($html)['ok']);

		$geometry = self::$full;
		$geometry['page']['objects'][0]['w'] = 0;
		self::assertFalse(Mmd1::validateDocument($geometry)['ok']);

		$tags = self::$full;
		$tags['page']['tags'] = ['alpha', 'ALPHA'];
		self::assertFalse(Mmd1::validateDocument($tags)['ok']);
	}

	public function testRejectsAttachmentChoiceViolationsAndOversizeInk(): void {
		$both = self::$full;
		$both['page']['objects'][5]['data']['linkedFileId'] = 7;
		self::assertFalse(Mmd1::validateDocument($both)['ok']);

		$neither = self::$full;
		unset($neither['page']['objects'][5]['data']['embeddedAttachmentId']);
		self::assertFalse(Mmd1::validateDocument($neither)['ok']);

		$tooMany = self::$full;
		$tooMany['page']['objects'][3]['data']['strokes'][0]['points'] = array_fill(0, 20001, [0, 0, 0.5, 0, 0, 0]);
		self::assertFalse(Mmd1::validateDocument($tooMany)['ok']);
	}

	public function testPlaintextAndReferences(): void {
		$text = Mmd1::extractPlainText(self::$full);
		self::assertStringContainsString('Every object', $text);
		self::assertStringContainsString('Buy milk', $text);
		self::assertStringContainsString('We agreed to ship the alpha', $text);

		$refs = Mmd1::extractReferences(self::$full);
		$has = static fn(string $type, string $target): bool => (bool)array_filter(
			$refs,
			static fn(array $r): bool => ($r['type'] ?? null) === $type && ($r['target'] ?? null) === $target,
		);
		self::assertTrue($has('page', '44444444-4444-4444-8444-444444444444'));
		self::assertTrue($has('attachment', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'));
		self::assertTrue($has('file', '42'));
	}

	public function testMigrationRoundTripAndRejectUnknownVersion(): void {
		$ok = Mmd1::migrateDocument(self::$full);
		self::assertTrue($ok['ok']);
		self::assertSame(
			Mmd1::canonicalizeDocument(self::$full),
			Mmd1::canonicalizeDocument($ok['value']),
		);
		self::assertFalse(Mmd1::migrateDocument([...self::$full, 'version' => 2])['ok']);
	}

	public function testApplyBatchAppliesAtomically(): void {
		$now = '2026-12-07T11:00:00Z';
		$ops = [
			['opUuid' => 'op-1', 'type' => 'page_meta_update', 'title' => 'Renamed', 'tags' => ['x']],
			['opUuid' => 'op-2', 'type' => 'object_create', 'object' => Mmd1::createObject('text', 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', $now, 'alice', ['blockId' => 'newblock'])],
			['opUuid' => 'op-3', 'type' => 'text_blocks_upsert', 'objectUuid' => 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', 'blocks' => [['blockId' => 'newblock', 'kind' => 'paragraph', 'indent' => 0, 'runs' => [['text' => 'Hello', 'marks' => []]]]]],
			['opUuid' => 'op-4', 'type' => 'object_transform', 'objectUuid' => 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', 'x' => 100, 'z' => 9],
		];
		$r = Mmd1::applyBatch(self::$minimal, $ops, $now);
		self::assertTrue($r['ok']);
		self::assertSame('Renamed', $r['value']['page']['title']);
		self::assertCount(1, $r['value']['page']['objects']);
		self::assertSame(100, $r['value']['page']['objects'][0]['x']);

		$bad = Mmd1::applyBatch(self::$minimal, [$ops[0], ['opUuid' => 'op-bad', 'type' => 'nope']]);
		self::assertFalse($bad['ok']);
		self::assertStringContainsString('ops[1]', $bad['errors'][0]);
	}

	public function testCreateObjectDefaultsValidateWhenContentComplete(): void {
		$now = '2026-12-07T11:00:00Z';
		$uuid = '12121212-1212-4212-8212-121212121212';
		foreach (['text', 'checklist', 'table', 'ink', 'shape', 'image', 'file', 'audio'] as $type) {
			$obj = Mmd1::createObject($type, $uuid, $now, 'alice', ['blockId' => 'block']);
			if ($type === 'file') {
				$obj['data']['displayName'] = 'file.bin';
			}
			$doc = Mmd1::newPage('13131313-1313-4313-8313-131313131313', 'Page', $now, 'alice');
			$doc['page']['objects'][] = $obj;
			$r = Mmd1::validateDocument($doc);
			self::assertTrue($r['ok'], $type . ': ' . implode('; ', $r['errors'] ?? []));
		}
	}

	public function testUnknownFieldsAreReportedWithPath(): void {
		$doc = self::$minimal;
		$doc['page']['bogus'] = 'x';
		$r = Mmd1::validateDocument($doc);
		self::assertFalse($r['ok']);
		self::assertNotEmpty(array_filter(
			$r['errors'],
			static fn(string $e): bool => str_contains($e, 'page') && str_contains($e, 'bogus'),
		));
	}

	public function testNewBlockKindsAndOptionalFieldsValidate(): void {
		$doc = self::$full;
		foreach (['quote', 'callout', 'toggle'] as $kind) {
			$doc['page']['objects'][0]['data']['blocks'] = [[
				'blockId' => 'b1', 'kind' => $kind, 'indent' => 2,
				'runs' => [['text' => 'x', 'marks' => []]],
			]];
			$r = Mmd1::validateDocument($doc);
			self::assertTrue($r['ok'], $kind . ': ' . implode('; ', $r['errors'] ?? []));
		}
		// optional fields allowed
		$doc['page']['objects'][0]['data']['blocks'][0]['icon'] = '💡';
		$doc['page']['objects'][0]['data']['blocks'][0]['collapsed'] = true;
		self::assertTrue(Mmd1::validateDocument($doc)['ok']);
		// wrong types rejected
		$doc['page']['objects'][0]['data']['blocks'][0]['collapsed'] = 'yes';
		self::assertFalse(Mmd1::validateDocument($doc)['ok']);
	}

	public function testFrameAndConnectorValidateAndCreate(): void {
		$now = '2026-12-11T10:00:00Z';
		$a = '16161616-1616-4616-8616-161616161616';
		$b = '17171717-1717-4717-8717-171717171717';
		$frame = Mmd1::createObject('frame', '18181818-1818-4818-8818-181818181818', $now, 'alice', ['title' => 'Plan', 'color' => 'purple']);
		$conn = Mmd1::createObject('connector', '19191919-1919-4919-8919-191919191919', $now, 'alice', ['fromUuid' => $a, 'toUuid' => $b, 'fromAnchor' => 'right', 'toAnchor' => 'left', 'color' => '#2563eb', 'width' => 3]);
		$doc = Mmd1::newPage('1a1a1a1a-1a1a-4a1a-8a1a-1a1a1a1a1a1a', 'WB', $now, 'alice');
		$doc['page']['objects'][] = $frame;
		$doc['page']['objects'][] = $conn;
		$r = Mmd1::validateDocument($doc);
		self::assertTrue($r['ok'], implode('; ', $r['errors'] ?? []));

		$bad = $conn;
		$bad['data']['fromAnchor'] = 'middle';
		$doc2 = $doc;
		$doc2['page']['objects'][1] = $bad;
		self::assertFalse(Mmd1::validateDocument($doc2)['ok']);

		$self = $conn;
		$self['data']['toUuid'] = $a;
		$doc2['page']['objects'][1] = $self;
		self::assertFalse(Mmd1::validateDocument($doc2)['ok']);

		$badFrame = $frame;
		$badFrame['data']['color'] = 'chartreuse';
		$doc2['page']['objects'][0] = $badFrame;
		$doc2['page']['objects'][1] = $conn;
		self::assertFalse(Mmd1::validateDocument($doc2)['ok']);
	}

	public function testEndpointDeleteCascadesToConnectors(): void {
		$now = '2026-12-11T10:00:00Z';
		$a = '1b1b1b1b-1b1b-4b1b-8b1b-1b1b1b1b1b1b';
		$b = '1c1c1c1c-1c1c-4c1c-8c1c-1c1c1c1c1c1c';
		$doc = Mmd1::newPage('1d1d1d1d-1d1d-4d1d-8d1d-1d1d1d1d1d1d', 'WB', $now, 'alice');
		$textA = Mmd1::createObject('text', $a, $now, 'alice', ['blockId' => 'ba']);
		$textB = Mmd1::createObject('text', $b, $now, 'alice', ['blockId' => 'bb']);
		$conn = Mmd1::createObject('connector', '1e1e1e1e-1e1e-4e1e-8e1e-1e1e1e1e1e1e', $now, 'alice', ['fromUuid' => $a, 'toUuid' => $b]);
		foreach ([$textA, $textB, $conn] as $o) $doc['page']['objects'][] = $o;
		$r = Mmd1::applyOperation($doc, ['opUuid' => 'op-del', 'type' => 'object_delete', 'objectUuid' => $a]);
		self::assertTrue($r['ok'], implode('; ', $r['errors'] ?? []));
		$byUuid = [];
		foreach ($r['value']['page']['objects'] as $o) $byUuid[$o['uuid']] = $o;
		self::assertTrue($byUuid[$a]['deleted']);
		self::assertTrue($byUuid[$conn['uuid']]['deleted'], 'connector tombstoned with endpoint');
		self::assertFalse($byUuid[$b]['deleted'], 'other endpoint untouched');
	}

	public function testObjectsReorderPermutesLiveObjectsOnly(): void {
		$doc = self::$full;
		$live = array_values(array_map(
			static fn(array $o): string => $o['uuid'],
			array_filter($doc['page']['objects'], static fn(array $o): bool => !($o['deleted'] ?? false)),
		));
		$reversed = array_reverse($live);
		$r = Mmd1::applyOperation($doc, ['opUuid' => 'op-1', 'type' => 'objects_reorder', 'order' => $reversed]);
		self::assertTrue($r['ok']);
		$after = array_values(array_map(
			static fn(array $o): string => $o['uuid'],
			array_filter($r['value']['page']['objects'], static fn(array $o): bool => !($o['deleted'] ?? false)),
		));
		self::assertSame($reversed, $after);
		// missing a uuid -> rejected
		$bad = Mmd1::applyOperation($doc, ['opUuid' => 'op-2', 'type' => 'objects_reorder', 'order' => array_slice($live, 1)]);
		self::assertFalse($bad['ok']);
		// unknown uuid -> rejected
		$bad2 = Mmd1::applyOperation($doc, ['opUuid' => 'op-3', 'type' => 'objects_reorder', 'order' => array_merge(array_slice($live, 1), ['ffffffff-ffff-4fff-8fff-ffffffffffff'])]);
		self::assertFalse($bad2['ok']);
	}

	public function testTableCellEditRoundTripsViaPayloadUpdate(): void {
		$now = '2026-12-09T12:00:00Z';
		$doc = Mmd1::newPage('14141414-1414-4414-8414-141414141414', 'Page', $now, 'alice');
		$obj = Mmd1::createObject('table', '15151515-1515-4515-8515-151515151515', $now, 'alice', ['blockId' => 'tb']);
		$r = Mmd1::applyOperation($doc, ['opUuid' => 'op-t1', 'type' => 'object_create', 'object' => $obj]);
		self::assertTrue($r['ok'], implode('; ', $r['errors'] ?? []));
		// Edit one cell's first block — the web editor sends the FULL data object
		// because object_payload_update replaces `data` wholesale.
		$data = $r['value']['page']['objects'][0]['data'];
		$data['cells'][1][0]['blocks'][0]['runs'] = [['text' => 'edited cell', 'marks' => ['bold' => true]]];
		$u = Mmd1::applyOperation($r['value'], ['opUuid' => 'op-t2', 'type' => 'object_payload_update',
			'objectUuid' => '15151515-1515-4515-8515-151515151515', 'data' => $data]);
		self::assertTrue($u['ok'], implode('; ', $u['errors'] ?? []));
		$cell = $u['value']['page']['objects'][0]['data']['cells'][1][0];
		self::assertSame('edited cell', $cell['blocks'][0]['runs'][0]['text']);
		// geometry untouched, doc still validates
		$v = Mmd1::validateDocument($u['value']);
		self::assertTrue($v['ok'], implode('; ', $v['errors'] ?? []));
	}
}
