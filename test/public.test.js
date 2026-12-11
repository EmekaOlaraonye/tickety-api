import { strict as assert } from 'node:assert';
import { test, describe, before, after } from 'node:test';
import { Timestamp } from 'firebase-admin/firestore';

import { buildApp } from '../src/app.js';
import { toPublicResource } from '../src/services/event-service.js';

/**
 * The unauthenticated surface.
 *
 * Two things are worth pinning down here, and they pull in opposite
 * directions. These routes must be reachable without a token — that is their
 * entire purpose, and a stray guard would make the customer web surface
 * unbuildable. And they must publish less than the signed-in catalogue does,
 * because whatever they return is public to the internet.
 *
 * The mapper is tested directly, as `resources.test.js` does: a stub document
 * is a faithful input, and no emulator is needed. The routes are tested
 * through `app.inject()` for reachability only.
 */

/** A stub Firestore document. The mappers touch `id` and `data()`. */
const doc = (id, data) => ({ id, data: () => data });

const NOW = new Date('2026-06-15T12:00:00.000Z');
const soon = Timestamp.fromDate(new Date('2026-06-20T19:00:00.000Z'));
const past = Timestamp.fromDate(new Date('2026-06-01T19:00:00.000Z'));

describe('toPublicResource withholds what a visitor should not see', () => {
  const event = toPublicResource(
    doc('evt_1', {
      Name: 'Kgalagadi Nights',
      Category: 'Music',
      Description: 'Two stages, six acts.',
      Location: 'Notwane Grounds',
      Date: soon,
      Duration: 180,
      Price: 250,
      Stock: 40,
      Thumbnail: 'https://example.com/a.png',
      IsFeatured: true,
      organiserId: 'org_7',
      createdAt: past,
    }),
    { now: NOW }
  );

  test('never publishes the exact stock count', () => {
    // A count turns the catalogue into an inventory feed, and it is
    // commercially sensitive. The band is what a shop window needs.
    assert.equal(event.stock, undefined);
    assert.equal(event.availability, 'available');
  });

  test('never publishes internal or operational fields', () => {
    for (const field of ['organiserId', 'createdAt', 'updatedAt', 'rawDate']) {
      assert.equal(event[field], undefined, `${field} must not be published`);
    }
  });

  test('publishes what a page actually needs', () => {
    assert.equal(event.title, 'Kgalagadi Nights');
    assert.equal(event.location, 'Notwane Grounds');
    assert.equal(event.price, 250);
    assert.equal(event.description, 'Two stages, six acts.');
    assert.equal(event.startsAt, '2026-06-20T19:00:00.000Z');
    assert.equal(event.isFeatured, true);
  });
});

describe('availability banding', () => {
  const band = (stock, date = soon) =>
    toPublicResource(doc('evt', { Stock: stock, Date: date }), { now: NOW });

  test('sold out at zero or below', () => {
    assert.equal(band(0).availability, 'soldOut');
    assert.equal(band(0).onSale, false);
    // A negative count is nonsense in a document, but it must not read as
    // "available".
    assert.equal(band(-3).availability, 'soldOut');
  });

  test('low at ten or fewer, matching the customer app', () => {
    assert.equal(band(1).availability, 'low');
    assert.equal(band(10).availability, 'low');
    assert.equal(band(11).availability, 'available');
  });

  test('a started event is not on sale even with seats left', () => {
    const started = band(50, past);
    assert.equal(started.hasStarted, true);
    assert.equal(started.onSale, false);
    assert.equal(started.availability, 'available');
  });

  test('an unreadable date counts as not started', () => {
    // Legacy rows wrote `Date` as a locale string. Treating those as "past"
    // would quietly empty the public catalogue.
    const undated = toPublicResource(
      doc('evt', { Stock: 5, Date: 'sometime next year' }),
      { now: NOW }
    );
    assert.equal(undated.startsAt, null);
    assert.equal(undated.hasStarted, false);
    assert.equal(undated.onSale, true);
  });

  test('a sparse document maps without throwing', () => {
    const empty = toPublicResource(doc('evt', {}), { now: NOW });
    assert.equal(empty.title, '');
    assert.equal(empty.price, 0);
    assert.equal(empty.availability, 'soldOut');
  });
});

describe('the public routes need no token', () => {
  let app;

  before(async () => {
    app = await buildApp({ logger: false });
    await app.ready();
  });

  after(async () => {
    await app.close();
  });

  /**
   * Reachability, not behaviour.
   *
   * Without credentials the handler gets as far as Firestore and fails there,
   * so the status is a 500 rather than a 200 — exactly as `app.test.js` can
   * only test the gate. What matters is that it is NOT a 401: a 401 would mean
   * a guard crept back onto these routes and the web surface had gone dark for
   * everyone without an account.
   */
  for (const url of ['/v1/public/events', '/v1/public/events/evt_1']) {
    test(`${url} is not refused for want of a token`, async () => {
      const response = await app.inject({ method: 'GET', url });
      assert.notEqual(response.statusCode, 401, `${url} answered 401`);
      assert.notEqual(response.statusCode, 403, `${url} answered 403`);
      assert.notEqual(response.statusCode, 404, `${url} is not routed`);
    });
  }

  test('the signed-in catalogue still requires a token', async () => {
    // The counterpart assertion: adding the open routes must not have opened
    // the authenticated ones.
    const response = await app.inject({ method: 'GET', url: '/v1/events' });
    assert.equal(response.statusCode, 401);
  });

  test('the generated OpenAPI marks the public routes as open', async () => {
    const spec = app.swagger();
    const listing = spec.paths['/public/events'].get;
    assert.deepEqual(listing.security, []);
    assert.deepEqual(spec.paths['/public/events/{id}'].get.security, []);
    // And that the document-wide requirement is still there for everything
    // else, so `security: []` means something.
    assert.deepEqual(spec.security, [{ firebaseIdToken: [] }]);
  });
});
