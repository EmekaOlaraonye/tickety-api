import { strict as assert } from 'node:assert';
import { test, describe } from 'node:test';

import { restoreRefusal } from '../src/services/order-service.js';

/**
 * Whether a voided seat may be put back.
 *
 * The rule lives in its own function precisely so it can be tested: the
 * enforcement around it runs inside a Firestore transaction, which needs the
 * emulator, but the decision itself takes a status and returns a reason.
 *
 * What it protects is money. A refunded order has already had its seats
 * voided, its seats returned to sale, and its payment settled outside this
 * platform. Restoring one of those seats hands the customer a working ticket
 * for money they have been given back — and the admin panel's own guard
 * against this is only a withheld button, which anything calling the endpoint
 * directly ignores.
 */

describe('restoreRefusal', () => {
  test('allows a seat from an ordinary order', () => {
    assert.equal(restoreRefusal('placed'), null);
  });

  test('refuses a seat from a refunded order', () => {
    const refusal = restoreRefusal('refunded');
    assert.ok(refusal, 'a refunded order must refuse');
    // The message has to say why, because it surfaces to whoever clicked.
    assert.match(refusal, /refunded/i);
    assert.match(refusal, /money already returned/i);
  });

  test('fails closed when the order cannot be identified', () => {
    // A seat carrying no userId or orderId, or whose order no longer exists.
    // Treating it as restorable would make an unattributable ticket common
    // property — the same call `tickets.js` makes for a missing eventId.
    assert.ok(restoreRefusal(null));
    assert.ok(restoreRefusal(undefined));
  });

  test('allows an unrecognised status rather than blocking every restore', () => {
    // Only `refunded` is known to be dangerous. A status this code has never
    // seen should not take the restore path away — a future `partially-paid`
    // must not silently become unrestorable.
    assert.equal(restoreRefusal('placed'), null);
    assert.equal(restoreRefusal('something-new'), null);
  });

  test('still refuses when the stored status is cased differently', () => {
    // A guard protecting money must not fail open because something upstream
    // wrote `Refunded` or padded the value.
    assert.ok(restoreRefusal('Refunded'));
    assert.ok(restoreRefusal('REFUNDED'));
    assert.ok(restoreRefusal('  refunded  '));
  });
});
