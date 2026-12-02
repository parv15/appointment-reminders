import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { dialCodeOf, servesDestination } from '../src/dial-codes';

describe('servesDestination', () => {
  test('a US sender serves US numbers and a Canadian sender serves Canadian numbers', () => {
    assert.equal(servesDestination('US', '+14155550132'), true);
    assert.equal(servesDestination('CA', '+14165550132'), true);
  });

  test('a US sender does not serve Canadian numbers and the other way round', () => {
    for (const phone of ['+14165550132', '+16045550132', '+15145550132', '+19055550132', '+18675550132']) {
      assert.equal(servesDestination('US', phone), false, phone);
      assert.equal(servesDestination('CA', phone), true, phone);
    }
    for (const phone of ['+12125550132', '+14155550132', '+13105550132', '+17135550132']) {
      assert.equal(servesDestination('CA', phone), false, phone);
    }
  });

  test('country codes are matched ignoring case', () => {
    assert.equal(servesDestination('us', '+14155550132'), true);
    assert.equal(servesDestination('ca', '+14165550132'), true);
    assert.equal(dialCodeOf('gb'), '+44');
  });

  test('other countries match on the dial code only', () => {
    assert.equal(servesDestination('GB', '+442071234567'), true);
    assert.equal(servesDestination('GB', '+14155550132'), false);
    assert.equal(servesDestination('DE', '+4915112345678'), true);
  });

  test('unknown countries and numbers without a plus never match', () => {
    assert.equal(servesDestination('ZZ', '+14155550132'), false);
    assert.equal(servesDestination('US', '14155550132'), false);
    assert.equal(servesDestination('US', ''), false);
  });
});
