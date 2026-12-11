import { strict as assert } from 'node:assert';
import { test, describe } from 'node:test';

import { ApiError, fromFirebase } from '../src/lib/errors.js';

/**
 * How a driver failure becomes a problem response.
 *
 * This mapping is what every client sees on a bad day, and it decides two
 * things at once: whether the caller is told something they can act on, and
 * whether anything internal escapes while telling them. Both are easy to get
 * wrong in opposite directions — a bare 500 for a configuration mistake sends
 * someone hunting through logs, and an echoed driver message leaks collection
 * paths, index URLs and project ids.
 */

/** A Firebase/Firestore error as the SDKs actually throw them. */
const err = (code, message = 'driver detail') => Object.assign(new Error(message), { code });

describe('fromFirebase', () => {
  test('maps auth failures to the status the caller can act on', () => {
    assert.equal(fromFirebase(err('auth/email-already-exists')).status, 409);
    assert.equal(fromFirebase(err('auth/invalid-email')).status, 400);
    assert.equal(fromFirebase(err('auth/user-not-found')).status, 404);
    assert.equal(fromFirebase(err('auth/id-token-expired')).status, 401);
    assert.equal(fromFirebase(err('auth/id-token-revoked')).status, 401);
  });

  test('maps Firestore codes, numeric or named', () => {
    // The SDKs are inconsistent about which form they throw.
    assert.equal(fromFirebase(err(5)).status, 404);
    assert.equal(fromFirebase(err('not-found')).status, 404);
    assert.equal(fromFirebase(err(6)).status, 409);
    assert.equal(fromFirebase(err('already-exists')).status, 409);
    assert.equal(fromFirebase(err(7)).status, 403);
    assert.equal(fromFirebase(err('permission-denied')).status, 403);
    assert.equal(fromFirebase(err(8)).status, 429);
    assert.equal(fromFirebase(err(4)).status, 503);
    assert.equal(fromFirebase(err(14)).status, 503);
  });

  test('a missing index says so, instead of reading as our fault', () => {
    // FAILED_PRECONDITION is almost always an undeployed index. `/reports/sales`
    // with a date window is the live example: it needs the Orders
    // collection-group index on orderDate.
    for (const code of [9, 'failed-precondition']) {
      const problem = fromFirebase(err(code));

      assert.equal(problem.status, 503);
      assert.match(problem.detail, /indexes have not been deployed/i);
      assert.match(problem.detail, /firebase deploy --only firestore:indexes/);
    }
  });

  test('does not echo the driver message, whatever the code', () => {
    // Firestore's own FAILED_PRECONDITION text carries a console URL with the
    // project id in it; the auth errors name internals of their own.
    const leaky = err(
      9,
      'The query requires an index. Create it here: https://console.firebase.google.com/project/ticketycustomer/firestore/indexes?create_composite=Ci1w'
    );

    const problem = fromFirebase(leaky);

    assert.equal(problem.detail.includes('ticketycustomer'), false);
    assert.equal(problem.detail.includes('console.firebase.google.com'), false);
  });

  test('an unrecognised failure is a 500 that admits nothing', () => {
    const problem = fromFirebase(err('something-nobody-mapped', 'at /srv/api/src/secret.js:42'));

    assert.equal(problem.status, 500);
    assert.equal(problem.detail.includes('secret.js'), false);
    // The original is kept as `cause` so it reaches the log in full while the
    // response stays generic.
    assert.ok(problem instanceof ApiError);
  });

  test('survives a throw that is not shaped like a Firebase error', () => {
    // A null, a string, a plain object: the error handler must still produce a
    // problem rather than throwing while handling a throw.
    for (const value of [null, undefined, 'a string', {}, new Error('plain')]) {
      assert.equal(fromFirebase(value).status, 500);
    }
  });
});

describe('problem serialisation', () => {
  test('carries a stable type URI a client can branch on', () => {
    const problem = new ApiError(409, 'conflict', 'Conflict', 'Already refunded.');
    const body = problem.toProblem('/v1/orders/usr_1/ord_1/refund');

    assert.equal(body.type, 'https://tickety.app/problems/conflict');
    assert.equal(body.status, 409);
    assert.equal(body.instance, '/v1/orders/usr_1/ord_1/refund');
  });
});
