import { strict as assert } from 'node:assert';
import { test, describe, before, beforeEach } from 'node:test';

import { COLLECTIONS, db } from '../../src/lib/firebase.js';
import { setTicketStatus } from '../../src/services/order-service.js';
import { remove as removeEvent } from '../../src/services/event-service.js';

/**
 * The remaining guarded write paths, against a real Firestore.
 *
 * Both of these refuse more often than they act, and a guard that quietly
 * stops guarding looks exactly like one that works. Voiding and restoring a
 * seat decides whether a person gets through a door; deleting an event
 * decides whether tickets already sold still point at anything.
 *
 * Run by `npm run test:integration`, alongside the refund cases.
 */

const EVENT_ID = 'evt_maitisong_jazz';
const USER_ID = 'usr_kagiso';

async function seedTicket(
  ticketId,
  { status = 'valid', orderId = 'ord_1', orderStatus = 'placed', withOrder = true } = {}
) {
  const batch = db.batch();

  batch.set(db.collection(COLLECTIONS.issuedTickets).doc(ticketId), {
    orderId,
    // The restore guard traces a seat back to its order through these two.
    userId: USER_ID,
    eventId: EVENT_ID,
    holderName: 'Kagiso Molefe',
    seat: 1,
    seatCount: 1,
    status,
  });

  if (withOrder) {
    batch.set(
      db.collection(COLLECTIONS.users).doc(USER_ID).collection(COLLECTIONS.orders).doc(orderId),
      { status: orderStatus, items: [] }
    );
  }

  await batch.commit();
}

/**
 * This file's own fixtures only.
 *
 * `node --test` runs test files in parallel and they share one emulator, so a
 * wipe of whole collections would delete the refund suite's data mid-run. Each
 * file owns an event id and a customer, and clears nothing else.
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

const ticketDoc = (id) => db.collection(COLLECTIONS.issuedTickets).doc(id).get();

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
describe('ticket void and restore (emulator)', { concurrency: 1 }, () => {
  before(() => {
    assert.ok(
      process.env.FIRESTORE_EMULATOR_HOST,
      'FIRESTORE_EMULATOR_HOST is unset — run this through `npm run test:integration`.'
    );
  });

  beforeEach(wipe);

  test('voiding a seat stops it and records who and why', async () => {
    await seedTicket('tkt_1');

    const result = await setTicketStatus('tkt_1', 'void', {
      actor: 'uid_admin',
      reason: 'Chargeback',
    });

    assert.equal(result.status, 'void');

    const stored = await ticketDoc('tkt_1');
    assert.equal(stored.get('status'), 'void');
    assert.equal(stored.get('voidedBy'), 'uid_admin');
    assert.equal(stored.get('voidReason'), 'Chargeback');
  });

  test('a redeemed seat cannot be voided', async () => {
    // The holder is already inside. Rewriting the field now would misstate
    // what happened at the gate, and attendance is derived from it.
    await seedTicket('tkt_2', { status: 'redeemed' });

    await assert.rejects(
      () => setTicketStatus('tkt_2', 'void', { actor: 'uid_admin' }),
      (error) => error.status === 409 && /already been admitted/i.test(error.detail)
    );

    assert.equal((await ticketDoc('tkt_2')).get('status'), 'redeemed');
  });

  test('voiding an already-void seat is refused rather than rewriting its trail', async () => {
    await seedTicket('tkt_3', { status: 'void' });

    await assert.rejects(
      () => setTicketStatus('tkt_3', 'void', { actor: 'uid_admin' }),
      (error) => error.status === 409 && /already void/i.test(error.detail)
    );
  });

  test('restoring clears the void trail rather than leaving a stale reason', async () => {
    await seedTicket('tkt_4');
    await setTicketStatus('tkt_4', 'void', { actor: 'uid_admin', reason: 'Mistake' });

    const result = await setTicketStatus('tkt_4', 'valid', { actor: 'uid_admin' });

    assert.equal(result.status, 'valid');

    // A ticket that works again must not still say why it was stopped.
    const stored = await ticketDoc('tkt_4');
    assert.equal(stored.get('voidedAt'), null);
    assert.equal(stored.get('voidedBy'), null);
    assert.equal(stored.get('voidReason'), null);
  });

  test('a refunded order’s seat cannot be restored', async () => {
    // The money went back. Restoring would hand the holder a working ticket
    // for a seat they were refunded, and nothing downstream would notice.
    await seedTicket('tkt_5', { status: 'void', orderStatus: 'refunded' });

    await assert.rejects(
      () => setTicketStatus('tkt_5', 'valid', { actor: 'uid_admin' }),
      (error) => error.status === 409 && /money already returned/i.test(error.detail)
    );

    assert.equal((await ticketDoc('tkt_5')).get('status'), 'void');
  });

  test('the refusal does not depend on how the status was capitalised', async () => {
    // Written as a lowercase literal by this codebase, but a guard protecting
    // money should not fail open because something upstream wrote `Refunded`.
    await seedTicket('tkt_6', { status: 'void', orderStatus: 'Refunded' });

    await assert.rejects(
      () => setTicketStatus('tkt_6', 'valid', { actor: 'uid_admin' }),
      (error) => error.status === 409
    );
  });

  test('a seat that cannot be traced to an order is not restored', async () => {
    // Provenance unknown: reissuing is the safe path, and the message says so
    // rather than leaving the caller to guess.
    await seedTicket('tkt_7', { status: 'void', withOrder: false });

    await assert.rejects(
      () => setTicketStatus('tkt_7', 'valid', { actor: 'uid_admin' }),
      (error) => error.status === 409 && /cannot be traced to an order/i.test(error.detail)
    );
  });

  test('refuses a status that is neither valid nor void', async () => {
    await seedTicket('tkt_8');

    await assert.rejects(
      () => setTicketStatus('tkt_8', 'redeemed', { actor: 'uid_admin' }),
      (error) => error.status === 400
    );
  });

  test('refuses a ticket that does not exist', async () => {
    await assert.rejects(
      () => setTicketStatus('tkt_missing', 'void', { actor: 'uid_admin' }),
      (error) => error.status === 404
    );
  });
});

describe('event deletion (emulator)', { concurrency: 1 }, () => {
  beforeEach(wipe);

  const seedEvent = () =>
    db.collection(COLLECTIONS.events).doc(EVENT_ID).set({ Name: 'Maitisong Jazz Night', Stock: 5 });

  const eventExists = async () =>
    (await db.collection(COLLECTIONS.events).doc(EVENT_ID).get()).exists;

  test('deletes an event nobody has bought a ticket to', async () => {
    await seedEvent();

    await removeEvent(EVENT_ID);

    assert.equal(await eventExists(), false);
  });

  test('refuses while tickets are outstanding', async () => {
    // Deleting it would strand every ticket already sold: the holder keeps a
    // QR code for an event that no longer exists, and no door admits them.
    await seedEvent();
    await seedTicket('tkt_9');

    await assert.rejects(
      () => removeEvent(EVENT_ID),
      (error) => error.status === 409 && /already been issued/i.test(error.detail)
    );

    assert.equal(await eventExists(), true);
  });

  test('a voided seat still counts as issued', async () => {
    // The guard asks whether tickets exist, not whether they currently work —
    // a voided seat is still a record attached to this event.
    await seedEvent();
    await seedTicket('tkt_10', { status: 'void' });

    await assert.rejects(() => removeEvent(EVENT_ID), (error) => error.status === 409);
  });

  test('force deletes despite outstanding tickets', async () => {
    // The administrator-only escape hatch. It strands those tickets by
    // design, which is why nothing below admin can reach it.
    await seedEvent();
    await seedTicket('tkt_11');

    await removeEvent(EVENT_ID, { force: true });

    assert.equal(await eventExists(), false);
  });

  test('refuses an event that does not exist, force or not', async () => {
    await assert.rejects(() => removeEvent('evt_missing'), (error) => error.status === 404);
    await assert.rejects(
      () => removeEvent('evt_missing', { force: true }),
      (error) => error.status === 404
    );
  });
});
