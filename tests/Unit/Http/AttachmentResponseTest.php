<?php

declare(strict_types=1);

namespace OCA\MemoCheck\Tests\Unit\Http;

use OCA\MemoCheck\Http\AttachmentResponse;
use OCP\AppFramework\Http\IOutput;
use PHPUnit\Framework\TestCase;

/**
 * AttachmentResponse pins Content-Length from the caller-supplied real
 * size (fstat) — never from the filecache. Regression guard for the
 * "uploaded images render as a red filename" bug: FileDisplayResponse
 * used the stale-0 cache size and browsers discarded the whole body.
 */
final class AttachmentResponseTest extends TestCase {
	private function stream(string $bytes) {
		$stream = fopen('php://temp', 'r+b');
		self::assertIsResource($stream);
		fwrite($stream, $bytes);
		rewind($stream);
		return $stream;
	}

	public function testHeadersCarryRealContentLengthAndSafeDisposition(): void {
		$bytes = str_repeat("jpeg-bytes\xFF\xD8", 4000);
		$resp = new AttachmentResponse($this->stream($bytes), strlen($bytes), 'image/jpeg', 'photo.jpg', 'abc123');
		$headers = $resp->getHeaders();
		self::assertSame((string)strlen($bytes), $headers['Content-Length']);
		self::assertSame('image/jpeg', $headers['Content-Type']);
		self::assertSame('inline; filename="photo.jpg"', $headers['Content-Disposition']);
		self::assertSame('nosniff', $headers['X-Content-Type-Options']);
		self::assertSame('"abc123"', $headers['ETag']);
	}

	public function testCallbackHandsExactBytesToOutput(): void {
		$bytes = random_bytes(5000);
		$resp = new AttachmentResponse($this->stream($bytes), strlen($bytes), 'image/jpeg', 'x.jpg');
		$output = new class implements IOutput {
			public ?string $sent = null;
			public function setOutput($out) {
				$this->sent = $out;
			}
			public function getHttpResponseCode() {
				return 200;
			}
			public function setHttpResponseCode($code) {
			}
			public function setHeader($header) {
			}
			public function setReadfile($stream) {
				$this->sent = stream_get_contents($stream);
			}
			public function setCookie($name, $value, $expire, $path, $domain, $secure, $httpOnly, $sameSite = 'Lax') {
			}
		};
		$resp->callback($output);
		self::assertSame($bytes, $output->sent);
	}

	public function testFilenameIsSanitized(): void {
		$resp = new AttachmentResponse($this->stream('x'), 1, 'image/png', "../evil\"\r\n.png");
		self::assertSame('inline; filename="evil.png"', $resp->getHeaders()['Content-Disposition']);
	}

	/**
	 * Active or unknown content is never rendered as a document on the
	 * Nextcloud origin, whatever MIME the stored file reports (a Files
	 * rename can flip it). CSP is defense in depth, not the boundary.
	 *
	 * @dataProvider activeContentProvider
	 */
	public function testActiveContentIsNeverDeliveredInline(string $mime): void {
		$resp = new AttachmentResponse($this->stream('active'), 6, $mime, 'evil.bin');
		$headers = $resp->getHeaders();
		self::assertSame('application/octet-stream', $headers['Content-Type']);
		self::assertStringStartsWith('attachment;', $headers['Content-Disposition']);
	}

	public function activeContentProvider(): array {
		return [
			['text/html'],
			['text/html; charset=UTF-8'],
			['image/svg+xml'],
			['application/xhtml+xml'],
			['text/xml'],
			['application/javascript'],
			['application/x-httpd-php'],
		];
	}

	/** @dataProvider supportedMediaProvider */
	public function testSupportedMediaStaysInline(string $mime): void {
		$resp = new AttachmentResponse($this->stream('media'), 5, $mime, 'ok.bin');
		$headers = $resp->getHeaders();
		self::assertSame($mime, $headers['Content-Type']);
		self::assertStringStartsWith('inline;', $headers['Content-Disposition']);
	}

	public function supportedMediaProvider(): array {
		return [
			['image/png'],
			['image/jpeg'],
			['audio/mpeg'],
			['application/pdf'],
			['text/plain'],
		];
	}
}
