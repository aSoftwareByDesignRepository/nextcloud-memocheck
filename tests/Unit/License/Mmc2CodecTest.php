<?php

declare(strict_types=1);

namespace OCA\MemoCheck\Tests\Unit\License;

use OCA\MemoCheck\Config\VendorPublicKey;
use OCA\MemoCheck\License\Mmc2Codec;
use PHPUnit\Framework\TestCase;

final class Mmc2CodecTest extends TestCase
{
	private string $secretKey;

	protected function setUp(): void
	{
		parent::setUp();
		// Shared Check-family test seed → VendorPublicKey::TEST_PUBLIC_KEY_B64
		$seed = hash('sha256', 'projectcheck-pc2-test-signing-v1', true);
		$kp = sodium_crypto_sign_seed_keypair($seed);
		$this->secretKey = sodium_crypto_sign_secretkey($kp);
		$pub = sodium_crypto_sign_publickey($kp);
		putenv('MMC_VENDOR_PUBLIC_KEY_B64=' . VendorPublicKey::base64urlEncode($pub));
		putenv('MMC_ALLOW_VENDOR_KEY_OVERRIDE=1');
		if (!defined('PHPUNIT_RUNNING')) {
			define('PHPUNIT_RUNNING', true);
		}
	}

	protected function tearDown(): void
	{
		putenv('MMC_VENDOR_PUBLIC_KEY_B64');
		putenv('MMC_ALLOW_VENDOR_KEY_OVERRIDE');
		parent::tearDown();
	}

	public function testValidKeyRoundTrip(): void
	{
		$wire = $this->mint(40, '2099-12-31');
		self::assertSame('', Mmc2Codec::classifyError($wire));
		$parsed = Mmc2Codec::parseAndVerify($wire);
		self::assertNotNull($parsed);
		self::assertSame('memocheck', $parsed['payload']['product']);
		self::assertSame(40, $parsed['payload']['mobileSeats']);
	}

	public function testTamperedPayloadFailsSignature(): void
	{
		$wire = $this->mint(10, '2099-01-01');
		$parts = explode('.', $wire);
		$payload = json_decode(VendorPublicKey::base64urlDecode($parts[1]), true);
		$payload['mobileSeats'] = 9999;
		$parts[1] = VendorPublicKey::base64urlEncode(Mmc2Codec::canonicalJson($payload));
		$tampered = implode('.', $parts);
		self::assertSame(Mmc2Codec::ERROR_INVALID_SIGNATURE, Mmc2Codec::classifyError($tampered));
	}

	public function testWrongProductRejected(): void
	{
		$payload = [
			'v' => 2,
			'product' => 'projectcheck',
			'customerId' => 'acme-corp',
			'issuedAt' => '2026-01-01',
			'validUntil' => '2099-01-01',
			'mobileSeats' => 5,
		];
		$bytes = Mmc2Codec::canonicalJson($payload);
		$sig = sodium_crypto_sign_detached($bytes, $this->secretKey);
		$wire = 'MMC2.' . VendorPublicKey::base64urlEncode($bytes) . '.' . VendorPublicKey::base64urlEncode($sig);
		self::assertSame(Mmc2Codec::ERROR_INVALID_PAYLOAD, Mmc2Codec::classifyError($wire));
	}

	public function testExpiredKeyIsExpiredButWellFormed(): void
	{
		// classifyError covers format+signature+shape only; expiry is a
		// gate-time decision (LicenseService) via isExpired.
		$wire = $this->mint(5, '2020-01-01', '2020-01-01');
		self::assertSame('', Mmc2Codec::classifyError($wire));
		$parsed = Mmc2Codec::parseAndVerify($wire);
		self::assertNotNull($parsed);
		self::assertTrue(Mmc2Codec::isExpired($parsed['payload'], new \DateTimeImmutable('2026-01-01')));
	}

	public function testValidUntilBeforeIssuedAtRejected(): void
	{
		$wire = $this->mint(5, '2020-01-01', '2026-01-01');
		self::assertSame(Mmc2Codec::ERROR_INVALID_PAYLOAD, Mmc2Codec::classifyError($wire));
	}

	public function testGarbageRejectedAsInvalidFormat(): void
	{
		self::assertSame(Mmc2Codec::ERROR_INVALID_FORMAT, Mmc2Codec::classifyError('not-a-key'));
		self::assertSame(Mmc2Codec::ERROR_INVALID_FORMAT, Mmc2Codec::classifyError(''));
	}

	public function testIsValidOnInclusive(): void
	{
		self::assertTrue(Mmc2Codec::isValidOn('2026-07-26', '2026-07-26'));
		self::assertFalse(Mmc2Codec::isValidOn('2026-07-25', '2026-07-26'));
	}

	private function mint(int $seats, string $until, string $issuedAt = '2026-01-01'): string
	{
		$payload = [
			'v' => 2,
			'product' => 'memocheck',
			'customerId' => 'acme-corp',
			'issuedAt' => $issuedAt,
			'validUntil' => $until,
			'mobileSeats' => $seats,
		];
		$bytes = Mmc2Codec::canonicalJson($payload);
		$sig = sodium_crypto_sign_detached($bytes, $this->secretKey);
		return 'MMC2.' . VendorPublicKey::base64urlEncode($bytes) . '.' . VendorPublicKey::base64urlEncode($sig);
	}
}
