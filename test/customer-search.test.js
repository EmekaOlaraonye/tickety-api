import { strict as assert } from 'node:assert';
import { test, describe } from 'node:test';

import { planCustomerSearch } from '../src/services/account-service.js';

/**
 * What a search term asks Firestore for.
 *
 * The planning is pure so it can be tested without the emulator; the range
 * queries it describes cannot. What is worth pinning here is the arithmetic
 * that makes a prefix match work at all, and the one optimisation that saves
 * two reads per search.
 */

describe('planCustomerSearch', () => {
  test('an empty term is no search at all', () => {
    // Null means "list everyone", not "match nobody" — an empty search box
    // must not blank the table.
    assert.equal(planCustomerSearch(''), null);
    assert.equal(planCustomerSearch('   '), null);
    assert.equal(planCustomerSearch(null), null);
    assert.equal(planCustomerSearch(undefined), null);
  });

  test('trims the term, so a pasted address with a stray space still works', () => {
    assert.equal(planCustomerSearch('  k.moeti@example.co.bw  ').term, 'k.moeti@example.co.bw');
  });

  test('bounds the range with the last character in Firestore order', () => {
    const plan = planCustomerSearch('Kele');

    // [term, term + ) is every value starting with the term. Without
    // the sentinel there is no way to express "starts with" at all.
    assert.equal(plan.term, 'Kele');
    assert.equal(plan.upperBound, 'Kele');
    assert.ok(plan.upperBound > plan.term, 'the upper bound must sort after the term');
  });

  test('asks about email and both name fields for a plain term', () => {
    assert.deepEqual(planCustomerSearch('Kele').fields, ['Email', 'FirstName', 'LastName']);
  });

  test('asks only about email once the term contains an @', () => {
    // No first or last name contains an @, so querying the name fields would
    // be two reads that cannot match.
    assert.deepEqual(planCustomerSearch('k.moeti@example.co.bw').fields, ['Email']);
    assert.deepEqual(planCustomerSearch('@example.com').fields, ['Email']);
  });

  test('a term that is only punctuation is still a search', () => {
    // Odd, but not empty: '.' is a legitimate prefix of an email local part,
    // and silently ignoring it would look like a broken search box.
    assert.ok(planCustomerSearch('.'));
    assert.equal(planCustomerSearch('.').term, '.');
  });

  test('coerces a non-string term rather than throwing', () => {
    // The route validates `q` as a string, but the service is also called
    // directly and should not explode on a number.
    assert.equal(planCustomerSearch(267).term, '267');
  });
});
