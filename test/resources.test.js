import { strict as assert } from 'node:assert';
import { test, describe } from 'node:test';
import { Timestamp } from 'firebase-admin/firestore';

import {
  toResource as toOrder,
  toTicketResource,
  toHolderTicketResource,
  toHolderOrderResource,
} from '../src/services/order-service.js';
import { toResource as toEvent } from '../src/services/event-service.js';

/**
 * The document-to-resource mappers.
 *
 * These decide what each audience is handed, and they are the one part of the
 * service layer testable without the Firestore emulator — a mapper takes a
 * document and returns an object, so a stub document is a faithful input.
 *
 * Two things make them worth pinning down. They are where the ticket `secret`
 * is either withheld or released, and getting that backwards hands a working
 * ticket to whoever asks. And they are where the platform's legacy rows are
 * absorbed: dates written as locale strings, numbers written as strings,
 * fields that were simply never set.
 *
 * A Firestore document is faked rather than mocked. The real thing exposes
 * `id`, `data()` and `ref`, which is all any of these touch.
 */

/** A stub Firestore document. `parent` mirrors Users/{uid}/Orders/{id}. */
const doc = (id, data, { userId = 'usr_1' } = {}) => ({
  id,
  data: () => data,
  ref: { parent: { parent: { id: userId } } },
});

/**
 * A real Timestamp, not a stub with a `toDate()` on it.
 *
 * The mappers' `toDate` helper branches on `instanceof Timestamp` before it
 * falls back to string parsing, so a look-alike object takes the wrong path
 * and resolves to null. Writing this test with a stub produced two failures
 * that looked like mapper bugs and were not — the class is cheap to construct
 * and needs no initialised app, so there is no reason to fake it.
 */
const stamp = (iso) => Timestamp.fromDate(new Date(iso));

describe('order -> staff resource', () => {
  test('sums the line items, and keeps the stored total beside it', () => {
    const order = toOrder(
      doc('ord_1', {
        orderDate: stamp('2026-10-11T18:00:00.000Z'),
        totalAmount: 420,
        items: [
          { ticketId: 'evt_1', title: 'Kasi Vibes', quantity: 2, price: 175 },
          { ticketId: 'evt_2', title: 'Sundowners', quantity: 1, price: 50 },
        ],
      })
    );

    // The sum is what this API treats as authoritative, because a mixed order
    // has to be attributed per organiser. The stored figure includes tax, and
    // the gap between the two is what a payment complaint turns on — so both
    // are present rather than reconciled away.
    assert.equal(order.total, 400);
    assert.equal(order.storedTotal, 420);
    assert.equal(order.seats, 3);
    assert.equal(order.userId, 'usr_1');
  });

  test('reads an event id from either field name', () => {
    // Line items say `ticketId`, because events live in a collection called
    // `Tickets`. Newer writes say `eventId`. Both have to resolve.
    const order = toOrder(
      doc('ord_2', {
        items: [
          { ticketId: 'evt_old', quantity: 1, price: 10 },
          { eventId: 'evt_new', quantity: 1, price: 10 },
          { quantity: 1, price: 10 },
        ],
      })
    );

    assert.deepEqual(
      order.items.map((line) => line.eventId),
      ['evt_old', 'evt_new', null]
    );
  });

  test('an order with no status is placed, not blank', () => {
    const order = toOrder(doc('ord_3', { items: [] }));

    assert.equal(order.status, 'placed');
    assert.equal(order.refundedAt, null);
    assert.equal(order.refundReason, null);
  });

  test('carries the refund trail once one exists', () => {
    const order = toOrder(
      doc('ord_4', {
        status: 'refunded',
        refundedAt: stamp('2026-10-12T09:00:00.000Z'),
        refundedBy: 'uid_admin',
        refundReason: 'Event postponed',
        items: [],
      })
    );

    assert.equal(order.status, 'refunded');
    assert.equal(order.refundedAt, '2026-10-12T09:00:00.000Z');
    assert.equal(order.refundedBy, 'uid_admin');
    assert.equal(order.refundReason, 'Event postponed');
  });

  test('survives an order whose items field is missing or malformed', () => {
    // placeOrder has written these; a mapper that throws here takes the whole
    // orders list down with it.
    for (const items of [undefined, null, 'not an array', {}]) {
      const order = toOrder(doc('ord_5', { items }));
      assert.deepEqual(order.items, []);
      assert.equal(order.seats, 0);
      assert.equal(order.total, 0);
    }
  });
});

describe('ticket -> staff resource', () => {
  test('never includes the secret, whatever the document holds', () => {
    // The rule the whole guest-list design rests on: a leaked secret is a
    // working ticket, and staff never need one.
    const ticket = toTicketResource(
      doc('tkt_1', {
        orderId: 'ord_1',
        eventId: 'evt_1',
        secret: 'super-secret-value',
        holderName: ' Naledi Moeti ',
        seat: 2,
        seatCount: 4,
        status: 'valid',
      })
    );

    assert.equal('secret' in ticket, false);
    assert.equal(JSON.stringify(ticket).includes('super-secret-value'), false);
    assert.equal(ticket.holderName, 'Naledi Moeti');
    assert.equal(ticket.seat, 2);
  });

  test('defaults a statusless ticket to valid, not to blank', () => {
    // A door reads this field. An empty string would be refused by
    // redeemTicket, turning away a holder whose ticket is fine.
    assert.equal(toTicketResource(doc('tkt_2', {})).status, 'valid');
  });
});

describe('ticket -> holder resource', () => {
  test('builds the QR payload the scanner parses', () => {
    const ticket = toHolderTicketResource(
      doc('tkt_3', { secret: 's3cret', eventTitle: ' Kasi Vibes ', seat: 1, seatCount: 2 })
    );

    assert.equal(ticket.qrPayload, 'TKT1:tkt_3:s3cret');
    assert.equal(ticket.eventTitle, 'Kasi Vibes');
  });

  test('a ticket stored without a secret gets null, not a half-built payload', () => {
    // `TKT1:tkt_4:` would scan, parse and fail at the door with a confusing
    // verdict. Null lets the app say the ticket is unusable before anyone
    // queues for it.
    assert.equal(toHolderTicketResource(doc('tkt_4', {})).qrPayload, null);
  });
});

describe('order -> holder resource', () => {
  test('reports what the customer was charged, not the line-item sum', () => {
    // The staff view deliberately disagrees with this one. A customer is owed
    // the figure that hit their card; serving them the sum would understate
    // every order by its tax.
    const order = toHolderOrderResource(
      doc('ord_6', {
        totalAmount: 420,
        subtotal: 400,
        tax: 20,
        paymentMethod: 'mobile money',
        items: [{ ticketId: 'evt_1', title: 'Kasi Vibes', quantity: 2, price: 200 }],
      })
    );

    assert.equal(order.total, 420);
    assert.equal(order.subtotal, 400);
    assert.equal(order.tax, 20);
    assert.equal(order.paymentMethod, 'mobile money');
  });

  test('distinguishes a missing total from a zero one', () => {
    const order = toHolderOrderResource(doc('ord_7', { items: [] }));

    assert.equal(order.total, null);
    assert.equal(order.tax, null);
  });
});

describe('event -> resource', () => {
  test('reads a real timestamp into startsAt and leaves rawDate empty', () => {
    const event = toEvent(
      doc('evt_1', {
        Name: ' Kasi Vibes Festival ',
        Date: stamp('2026-10-11T18:00:00.000Z'),
        Price: 350,
        Stock: 210,
        IsFeatured: true,
      })
    );

    assert.equal(event.startsAt, '2026-10-11T18:00:00.000Z');
    assert.equal(event.rawDate, null);
    assert.equal(event.title, 'Kasi Vibes Festival');
    assert.equal(event.isFeatured, true);
  });

  test('flags a legacy date it cannot read rather than dropping the event', () => {
    // AddEvent wrote `Date: selectedDate.toLocaleDateString()`. Those rows
    // still exist. Surfacing rawDate is what lets a client say "this needs
    // fixing" instead of showing a blank cell — and what stops the event
    // vanishing from a list sorted by date.
    const event = toEvent(doc('evt_2', { Name: 'Sunset Cycle Ride', Date: 'sometime in May' }));

    assert.equal(event.startsAt, null);
    assert.equal(event.rawDate, 'sometime in May');
  });

  test('a date that is a parseable string still resolves', () => {
    // Not every legacy row is unreadable; ISO strings were written too.
    const event = toEvent(doc('evt_3', { Date: '2026-10-11T18:00:00.000Z' }));

    assert.equal(event.startsAt, '2026-10-11T18:00:00.000Z');
    assert.equal(event.rawDate, null);
  });

  test('an event with no date at all reports neither', () => {
    const event = toEvent(doc('evt_4', { Name: 'Unscheduled' }));

    assert.equal(event.startsAt, null);
    // No date is not the same as a date we failed to read, and the admin UI
    // offers a repair prompt for exactly one of them.
    assert.equal(event.rawDate, null);
  });

  test('coerces numbers written as strings, which legacy rows did', () => {
    const event = toEvent(doc('evt_5', { Price: '350', Stock: '210', Duration: '420' }));

    assert.equal(event.price, 350);
    assert.equal(event.stock, 210);
    assert.equal(event.durationMinutes, 420);
  });

  test('is only featured when the flag is exactly true', () => {
    // `IsFeatured: 'false'` is truthy, and a loose check would feature every
    // event that had ever had the field set.
    for (const value of ['false', 'true', 1, 0, null, undefined]) {
      assert.equal(toEvent(doc('evt_6', { IsFeatured: value })).isFeatured, false);
    }
    assert.equal(toEvent(doc('evt_7', { IsFeatured: true })).isFeatured, true);
  });
});
