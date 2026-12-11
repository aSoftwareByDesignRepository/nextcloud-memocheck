<?php
/** Synced from _shared/agent-auth — do not edit app-side. */

declare(strict_types=1);

namespace OCA\MemoCheck\Tests\Unit\Agent;

use OCA\MemoCheck\Agent\AgentException;
use OCA\MemoCheck\Agent\AgentScopeChecker;
use PHPUnit\Framework\TestCase;

/**
 * Scope vocabulary is exact-match only — the checks an attacker would
 * probe first (wildcards, prefix tricks, case games) must all fail closed.
 */
class AgentScopeCheckerTest extends TestCase
{
	public function testValidFormatsAccepted(): void
	{
		$this->assertTrue(AgentScopeChecker::isValidFormat('memocheck:time_entries:read'));
		$this->assertTrue(AgentScopeChecker::isValidFormat('memocheck:invoices:write'));
		$this->assertTrue(AgentScopeChecker::isValidFormat('a1_b2:c3_d4:write'));
	}

	public function testInvalidFormatsRejected(): void
	{
		$cases = [
			'',
			'memocheck:time_entries',                 // missing action
			'memocheck:time_entries:read:extra',      // too many segments
			'memocheck:Time_Entries:READ',            // case games
			'memocheck:*:read',                       // wildcard resource
			'memocheck:time_entries:*',               // wildcard action
			'*:*:*',
			'memocheck:*',                            // app-wide wildcard
			'memocheck :time_entries:read',           // embedded space
			"memocheck:time_entries:read\n",          // control chars
			'memocheck:time-entries:read',            // dash not allowed
			'memocheck::read',                        // empty resource
			':time_entries:read',                      // empty app
			'memocheck:time_entries:delete',          // v1 action set is read|write only
		];
		foreach ($cases as $scope) {
			$this->assertFalse(
				AgentScopeChecker::isValidFormat($scope),
				"scope should be invalid: " . var_export($scope, true)
			);
		}
	}

	public function testPrefixGrantIsNotSatisfaction(): void
	{
		// granted scope that is a string-prefix of the requirement must NOT
		// satisfy — exact match is the whole security model.
		$this->assertFalse(
			AgentScopeChecker::satisfied(
				['memocheck:time_ent'],
				'memocheck:time_entries:write',
			)
		);
		$this->assertFalse(
			AgentScopeChecker::satisfied(
				['memocheck:time_entries:write_extra'],
				'memocheck:time_entries:write',
			)
		);
	}

	public function testReadDoesNotSatisfyWrite(): void
	{
		$granted = ['memocheck:time_entries:read'];
		$this->assertFalse(
			AgentScopeChecker::satisfied($granted, 'memocheck:time_entries:write'),
			'read scope must never satisfy a write requirement'
		);
		$this->assertTrue(AgentScopeChecker::satisfied($granted, 'memocheck:time_entries:read'));
	}

	public function testPrefixMatchIsNotSatisfaction(): void
	{
		$granted = ['memocheck:time_entr:write', 'memocheck:time_entries_extended:write'];
		$this->assertFalse(
			AgentScopeChecker::satisfied($granted, 'memocheck:time_entries:write'),
			'prefix/partial matches must not satisfy'
		);
	}

	public function testValidateGrantRequestDeduplicatesAndValidates(): void
	{
		$declared = ['memocheck:a:read', 'memocheck:b:write'];
		$grants = AgentScopeChecker::validateGrantRequest(
			['memocheck:a:read', ' memocheck:a:read ', 'memocheck:b:write'],
			$declared,
		);
		$this->assertSame(['memocheck:a:read', 'memocheck:b:write'], $grants);
	}

	public function testValidateGrantRequestRejectsUndeclared(): void
	{
		$this->expectException(AgentException::class);
		AgentScopeChecker::validateGrantRequest(
			['memocheck:secret:read'],
			['memocheck:a:read'],
		);
	}

	public function testValidateGrantRequestRejectsWildcard(): void
	{
		try {
			AgentScopeChecker::validateGrantRequest(['memocheck:*:read'], ['memocheck:a:read']);
			$this->fail('wildcard grant must throw');
		} catch (AgentException $e) {
			$this->assertSame('validation', $e->getErrorCode());
		}
	}

	public function testValidateGrantRequestRejectsEmpty(): void
	{
		try {
			AgentScopeChecker::validateGrantRequest(['  '], ['memocheck:a:read']);
			$this->fail('empty grant list must throw');
		} catch (AgentException $e) {
			$this->assertSame('validation', $e->getErrorCode());
		}
	}

	public function testValidateGrantRequestRejectsNonString(): void
	{
		try {
			AgentScopeChecker::validateGrantRequest([['nested']], ['memocheck:a:read']);
			$this->fail('non-string scope must throw');
		} catch (AgentException $e) {
			$this->assertSame('validation', $e->getErrorCode());
		}
	}
}
