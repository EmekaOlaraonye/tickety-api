import { strict as assert } from 'node:assert';
import { test, describe, before, beforeEach } from 'node:test';

import { auth, db } from '../../src/lib/firebase.js';
import { ROLES } from '../../src/lib/roles.js';
import {
  createAccount,
  deleteAccount,
  getAccount,
  listAccounts,
  passwordResetLink,
  setDisabled,
  setRole,
} from '../../src/services/account-service.js';

/**
 * Staff accounts, against the Auth and Firestore emulators.
 *
 * This is where the platform's access control is actually written. A role is
 * a custom claim, claims are baked into an ID token at issue time, and every
 * route in the API decides what a caller may do by reading one — so a mistake
 * here is not a wrong field in a response, it is a door account that can edit
 * the catalogue or an organiser who keeps access after being removed.
 *
 * The assertions are mostly about claims rather than return values, because
 * the claim is the thing with authority.
 */

const PROFILES = 'StaffAccounts';
const DOMAIN = 'accounts-itest.example';

const emailFor = (name) => `${name}@${DOMAIN}`;
const claimsOf = async (uid) => (await auth.getUser(uid)).customClaims ?? {};

/**
 * This file's own accounts only.
 *
 * Scoped by email domain rather than clearing the emulator: the integration
 * files run in parallel against one emulator, and this is the only one that
 * touches Auth — but the same discipline keeps it that way if another is
 * added.
 */
async function wipe() {
  const { users } = await auth.listUsers(1000);
  const mine = users.filter((user) => (user.email ?? '').endsWith(`@${DOMAIN}`));

  await Promise.all(
    mine.map(async (user) => {
      await auth.deleteUser(user.uid);
      await db.collection(PROFILES).doc(user.uid).delete();
    })
  );
}

/*
 * Suites run with concurrency 1.
 *
 * node:test runs a suite's subtests concurrently by default, and these share
 * one emulator: a `beforeEach` that clears fixtures would otherwise fire while
 * a sibling test was mid-transaction, which showed up as a seat that was
 * already void before the test that voids it had run. Set as a suite option
 * rather than --test-concurrency, which is newer than the Node version CI
 * pins.
 */
describe('staff accounts (emulator)', { concurrency: 1 }, () => {
  before(() => {
    assert.ok(
      process.env.FIRESTORE_EMULATOR_HOST && process.env.FIREBASE_AUTH_EMULATOR_HOST,
      'Emulator hosts are unset — run this through `npm run test:integration`.'
    );
  });

  beforeEach(wipe);

  describe('creating', { concurrency: 1 }, () => {
    test('mints a door account with a claim that actually lets it scan', async () => {
      const { account, setPasswordLink } = await createAccount({
        email: emailFor('door'),
        displayName: 'Main door',
        role: ROLES.SCANNER,
      });

      const claims = await claimsOf(account.uid);
      assert.equal(claims.role, 'scanner');

      // The legacy flag the deployed Cloud Functions and firestore.rules still
      // test. Dropping it would lock every door mid-migration.
      assert.equal(claims.staff, true);

      // A scanner carries no scope: it works any door its organiser points it
      // at, and must not inherit one that would widen its reach.
      assert.equal(claims.orgId, null);

      // The whole point of the flow: a link, never a password. Nobody — not
      // this API, not the caller — ever learns one.
      assert.match(setPasswordLink, /^https?:\/\//);
      assert.equal('password' in account, false);
    });

    test('scopes an organiser, and writes the profile beside the account', async () => {
      const { account } = await createAccount({
        email: emailFor('organiser'),
        displayName: 'Kasi Collective',
        role: ROLES.ORGANISER,
        orgId: 'kasi-collective',
        notes: 'Runs the festival',
      });

      assert.equal((await claimsOf(account.uid)).orgId, 'kasi-collective');

      const profile = await db.collection(PROFILES).doc(account.uid).get();
      assert.equal(profile.get('role'), 'organiser');
      assert.equal(profile.get('orgId'), 'kasi-collective');
      assert.equal(profile.get('notes'), 'Runs the festival');
    });

    test('refuses an organiser with no organisation', async () => {
      // An unscoped organiser is the account the API now refuses to serve at
      // all; it should never be mintable in the first place.
      await assert.rejects(
        () => createAccount({ email: emailFor('unscoped'), role: ROLES.ORGANISER }),
        (error) => error.status === 400 && /orgId/i.test(error.detail)
      );
    });

    test('refuses to create an administrator from nothing', async () => {
      // Admin is reached by promoting an existing account, which takes an
      // existing admin — so no path mints platform-level access from nothing.
      await assert.rejects(
        () => createAccount({ email: emailFor('admin'), role: ROLES.ADMIN }),
        (error) => error.status === 400 && /promotion/i.test(error.detail)
      );
    });

    test('refuses a second account on the same address', async () => {
      await createAccount({ email: emailFor('twice'), role: ROLES.SCANNER });

      await assert.rejects(
        () => createAccount({ email: emailFor('twice'), role: ROLES.SCANNER }),
        (error) => error.status === 409 && /already has an account/i.test(error.detail)
      );
    });
  });

  describe('changing a role', { concurrency: 1 }, () => {
    test('promotes a scanner to a scoped organiser', async () => {
      const { account } = await createAccount({ email: emailFor('promote'), role: ROLES.SCANNER });

      const updated = await setRole(account.uid, {
        role: ROLES.ORGANISER,
        orgId: 'kasi-collective',
      });

      assert.equal(updated.role, 'organiser');

      const claims = await claimsOf(account.uid);
      assert.equal(claims.role, 'organiser');
      assert.equal(claims.orgId, 'kasi-collective');
      assert.equal(claims.staff, true);
    });

    test('demoting to a customer strips every privilege', async () => {
      const { account } = await createAccount({
        email: emailFor('demote'),
        role: ROLES.ORGANISER,
        orgId: 'kasi-collective',
      });

      await setRole(account.uid, { role: null });

      // All three, not just `role`. A leftover `staff: true` would keep the
      // old backend treating them as privileged, and a leftover orgId would
      // scope them to an organisation they no longer belong to.
      const claims = await claimsOf(account.uid);
      assert.equal(claims.role, null);
      assert.equal(claims.staff, null);
      assert.equal(claims.orgId, null);
    });

    test('dropping an organiser to scanner clears the scope with it', async () => {
      const { account } = await createAccount({
        email: emailFor('narrow'),
        role: ROLES.ORGANISER,
        orgId: 'kasi-collective',
      });

      await setRole(account.uid, { role: ROLES.SCANNER });

      assert.equal((await claimsOf(account.uid)).orgId, null);
    });

    test('refuses to change the role of an account that does not exist', async () => {
      await assert.rejects(
        () => setRole('uid_missing', { role: ROLES.SCANNER }),
        (error) => error.status === 404
      );
    });
  });

  describe('suspending and deleting', { concurrency: 1 }, () => {
    test('suspending stops the account and restoring brings it back', async () => {
      const { account } = await createAccount({ email: emailFor('lost'), role: ROLES.SCANNER });

      assert.equal((await setDisabled(account.uid, true)).disabled, true);
      assert.equal((await auth.getUser(account.uid)).disabled, true);

      assert.equal((await setDisabled(account.uid, false)).disabled, false);
    });

    test('deleting removes the account and its profile together', async () => {
      const { account } = await createAccount({ email: emailFor('gone'), role: ROLES.SCANNER });

      await deleteAccount(account.uid);

      await assert.rejects(() => getAccount(account.uid), (error) => error.status === 404);

      // A profile left behind would keep the account in every staff listing,
      // pointing at a uid Auth can no longer resolve.
      assert.equal((await db.collection(PROFILES).doc(account.uid).get()).exists, false);
    });

    test('refuses to delete an account that does not exist', async () => {
      await assert.rejects(() => deleteAccount('uid_missing'), (error) => error.status === 404);
    });
  });

  describe('listing and links', { concurrency: 1 }, () => {
    test('lists by role, and narrows to one organisation', async () => {
      await createAccount({ email: emailFor('door-a'), role: ROLES.SCANNER });
      await createAccount({
        email: emailFor('org-a'),
        role: ROLES.ORGANISER,
        orgId: 'kasi-collective',
      });
      await createAccount({
        email: emailFor('org-b'),
        role: ROLES.ORGANISER,
        orgId: 'maitisong',
      });

      const mine = (page) => page.items.filter((a) => (a.email ?? '').endsWith(`@${DOMAIN}`));

      assert.equal(mine(await listAccounts({ role: ROLES.SCANNER })).length, 1);

      const organisers = mine(await listAccounts({ role: ROLES.ORGANISER }));
      assert.equal(organisers.length, 2);

      // The filter that keeps one organiser out of another's door accounts.
      const scoped = mine(await listAccounts({ role: ROLES.ORGANISER, orgId: 'maitisong' }));
      assert.deepEqual(
        scoped.map((account) => account.email),
        [emailFor('org-b')]
      );
    });

    test('issues a fresh set-password link for an existing account', async () => {
      const { account } = await createAccount({ email: emailFor('relink'), role: ROLES.SCANNER });

      assert.match(await passwordResetLink(account.uid), /^https?:\/\//);
    });

    test('refuses a link for an account that does not exist', async () => {
      await assert.rejects(
        () => passwordResetLink('uid_missing'),
        (error) => error.status === 404
      );
    });
  });
});
