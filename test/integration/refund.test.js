import { strict as assert } from 'node:assert';
import { test, describe, before, beforeEach } from 'node:test';

import { COLLECTIONS, db } from '../../src/lib/firebase.js';
import { refund } from '../../src/services/order-service.js';

/**
 * Refunds, against a real Firestore.
 *
 * Everything else in this suite stops at the auth gate or tests a pure
 * function, because the services talk to Firestore and a mock of Firestore
 * proves only that the mock behaves. This file runs against the emulator
 * instead, started by `npm run test:integration`, so the transaction is
 * exercised as written: reads before writes, a query inside the transaction,
 * and a server-side increment.
 *
 * It matters most here. A refund voids seats and moves stock, and it is the
 * one operation in the API that can quietly half-apply — void the tickets,
 * fail before the order is marked, and the money is owed with nothing
 * recording it.
 */

const EVENT_ID = 'evt_kasi_vibes';
const USER_ID = 'usr_naledi';

/** Seeds one order, its seats, and the event that sold them. */
async function seed({ orderId, seats = 2, ticketStatus = 'valid', stock = 10, orderStatus }) {
  const batch = db.batch();

  batch.set(db.collection(COLLECTIONS.events).doc(EVENT_ID), {
    Name: 'Kasi Vibes Festival',
    Stock: stock,
    Price: 350,
  });

  batch.set(
    db.collection(COLLECTIONS.users).doc(USER_ID).collection(COLLECTIONS.orders).doc(orderId),
    {
      totalAmount: 350 * seats,
      items: [{ ticketId: EVENT_ID, title: 'Kasi Vibes Festival', quantity: seats, price: 350 }],
      ...(orderStatus ? { status: orderStatus } : {}),
    }
  );

  for (let seat = 1; seat <= seats; seat += 1) {
    batch.set(db.collection(COLLECTIONS.issuedTickets).doc(`${orderId}_seat_${seat}`), {
      orderId,
      eventId: EVENT_ID,
      holderName: 'Naledi Moeti',
      seat,
      seatCount: seats,
      // The caller may want one seat already used or already stopped.
      status: typeof ticketStatus === 'function' ? ticketStatus(seat) : ticketStatus,
      secret: 'not-for-staff-eyes',
    });
  }

  await batch.commit();
}

/**
 * This file's own fixtures, so one case cannot colour the next.
 *
 * Scoped to this file's event and customer rather than emptying the
 * collections: `node --test` runs test files in parallel, every integration
 * file shares one emulator, and a wipe that deleted everything would pull the
 * ground out from under whichever file happened to be running beside it.
 */
async function wipe() {
  const tickets = await db
    .collection(COLLECTIONS.issuedTickets)
    .where('eventId', '==', EVENT_ID)
    .get();
  await Promise.all(tickets.docs.map((doc) => doc.ref.delete()));

  await db.collection(COLLECTIONS.events).doc(EVENT_ID).delete();

  const orders = await db
    .collection(COLLECTIONS.users)
    .doc(USER_ID)
    .collection(COLLECTIONS.orders)
    .get();
  await Promise.all(orders.docs.map((doc) => doc.ref.delete()));
}

const stockOf = async () =>
  (await db.collection(COLLECTIONS.events).doc(EVENT_ID).get()).get('Stock');

const ticketStatuses = async (orderId) => {
  const snapshot = await db
    .collection(COLLECTIONS.issuedTickets)
    .where('orderId', '==', orderId)
    .get();
  return snapshot.docs.map((doc) => doc.get('status')).sort();
};

/*
 * Two layers of serialisation, and both are load-bearing.
 *
 * `concurrency: 1` below keeps this suite's own subtests from overlapping:
 * node:test runs them concurrently by default, and `beforeEach(wipe)` would
 * fire while a sibling was mid-transaction, which showed up as a seat that was
 * already void before the test that voids it had run.
 *
 * That is not enough on its own, because node:test also runs test *files* in
 * parallel, one process each, and `wipe` clears whole collections rather than
 * only this file's fixtures — so a sibling file's wipe deletes these seats
 * mid-test. `npm run test:integration` therefore passes --test-concurrency=1,
 * which Node 20 does support, contrary to what this comment used to claim.
 * Running `node --test test/integration/` by hand without it will fail.
 *
 * The deeper fix is for `wipe` to delete only what this file seeded. Until
 * then, the flag is what keeps the suite honest.
 */
describe('refund (emulator)', { concurrency: 1 }, () => {
  before(() => {
    // A guard, not a convenience: without the variable the Admin SDK would
    // reach for real credentials and these writes would land in the live
    // project.
    assert.ok(
      process.env.FIRESTORE_EMULATOR_HOST,
      'FIRESTORE_EMULATOR_HOST is unset — run this through `npm run test:integration`.'
    );
  });

  beforeEach(wipe);

  test('marks the order, voids every seat, and puts the stock back', async () => {
    await seed({ orderId: 'ord_1', seats: 2, stock: 10 });

    const result = await refund(USER_ID, 'ord_1', { actor: 'uid_admin', reason: 'Postponed' });

    assert.equal(result.order.status, 'refunded');
    assert.equal(result.order.refundedBy, 'uid_admin');
    assert.equal(result.voidedSeats, 2);
    assert.deepEqual(result.restocked, [{ eventId: EVENT_ID, seats: 2 }]);

    assert.deepEqual(await ticketStatuses('ord_1'), ['void', 'void']);
    assert.equal(await stockOf(), 12);

    // The reason reaches the seats too, so a door asked "why was I refused?"
    // can answer without anyone opening the order.
    const seat = await db.collection(COLLECTIONS.issuedTickets).doc('ord_1_seat_1').get();
    assert.equal(seat.get('voidReason'), 'Postponed');
    assert.equal(seat.get('voidedBy'), 'uid_admin');
  });

  test('refuses outright when a seat was already admitted, changing nothing', async () => {
    // The rule worth proving: a partial refund here would void one seat, leave
    // the other admitted, and misstate attendance — so the whole thing is
    // rejected and the records are left exactly as they were.
    await seed({
      orderId: 'ord_2',
      seats: 2,
      stock: 10,
      ticketStatus: (seat) => (seat === 1 ? 'redeemed' : 'valid'),
    });

    await assert.rejects(
      () => refund(USER_ID, 'ord_2', { actor: 'uid_admin' }),
      (error) => error.status === 409 && /admitted at the door/i.test(error.detail)
    );

    assert.deepEqual(await ticketStatuses('ord_2'), ['redeemed', 'valid']);
    assert.equal(await stockOf(), 10);

    const order = await db
      .collection(COLLECTIONS.users)
      .doc(USER_ID)
      .collection(COLLECTIONS.orders)
      .doc('ord_2')
      .get();
    assert.equal(order.get('status'), undefined);
  });

  test('leaves an already-void seat alone and restocks only the live ones', async () => {
    // Refunding after a manual void is not a conflict: the end state is the
    // same, and the seat already off sale must not be credited twice.
    await seed({
      orderId: 'ord_3',
      seats: 3,
      stock: 10,
      ticketStatus: (seat) => (seat === 1 ? 'void' : 'valid'),
    });

    const result = await refund(USER_ID, 'ord_3', { actor: 'uid_admin' });

    assert.equal(result.voidedSeats, 2);
    assert.deepEqual(result.restocked, [{ eventId: EVENT_ID, seats: 2 }]);
    assert.equal(await stockOf(), 12);
    assert.deepEqual(await ticketStatuses('ord_3'), ['void', 'void', 'void']);
  });

  test('refuses a second refund of the same order', async () => {
    await seed({ orderId: 'ord_4', seats: 1, stock: 10 });

    await refund(USER_ID, 'ord_4', { actor: 'uid_admin' });

    await assert.rejects(
      () => refund(USER_ID, 'ord_4', { actor: 'uid_admin' }),
      (error) => error.status === 409 && /already been refunded/i.test(error.detail)
    );

    // The stock moved once, not twice — the check that makes a double-click
    // on a refund button harmless.
    assert.equal(await stockOf(), 11);
  });

  test('refunds an order whose event has since been deleted', async () => {
    await seed({ orderId: 'ord_5', seats: 2, stock: 10 });
    await db.collection(COLLECTIONS.events).doc(EVENT_ID).delete();

    const result = await refund(USER_ID, 'ord_5', { actor: 'uid_admin' });

    // The refund stands and the seats are stopped; there is simply nowhere to
    // put the stock back. Failing here would strand the customer's money
    // because of a row the organiser deleted.
    assert.equal(result.voidedSeats, 2);
    assert.deepEqual(result.restocked, []);
    assert.deepEqual(await ticketStatuses('ord_5'), ['void', 'void']);
  });

  test('refuses an order that does not exist', async () => {
    await assert.rejects(
      () => refund(USER_ID, 'ord_missing', { actor: 'uid_admin' }),
      (error) => error.status === 404
    );
  });
});
