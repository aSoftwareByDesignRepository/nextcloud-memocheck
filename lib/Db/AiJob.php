<?php
declare(strict_types=1);
namespace OCA\MemoCheck\Db;

use OCP\AppFramework\Db\Entity;

/**
 * AI job row (FM-15). Stores input DIGEST + byte counts and object
 * references only — never raw prompts or note content (spec §FM-15).
 * @method string getUid()
 * @method string getFeature()
 * @method string getStatus()
 * @method ?string getPageUuid()
 * @method ?string getObjectUuid()
 * @method string getInputDigest()
 * @method int getInputBytes()
 * @method ?int getProviderTaskId()
 * @method ?string getErrorCode()
 * @method string getIdemKey()
 * @method ?\DateTime getCreatedAt()
 * @method ?\DateTime getCompletedAt()
 */
class AiJob extends Entity {
	protected ?string $uid = null;
	protected ?string $feature = null;
	protected ?string $status = null;
	protected ?string $pageUuid = null;
	protected ?string $objectUuid = null;
	protected ?string $inputDigest = null;
	protected ?int $inputBytes = null;
	protected ?int $providerTaskId = null;
	protected ?string $errorCode = null;
	protected ?string $idemKey = null;
	protected ?\DateTime $createdAt = null;
	protected ?\DateTime $completedAt = null;

	public function __construct() {
		$this->addType('inputBytes', 'integer');
		$this->addType('providerTaskId', 'integer');
		$this->addType('createdAt', 'datetime');
		$this->addType('completedAt', 'datetime');
	}
}
