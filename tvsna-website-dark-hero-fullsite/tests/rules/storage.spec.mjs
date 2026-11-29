// Firebase Storage rules tests (storage.rules).
//
// Run with the Firestore tests:
//   firebase emulators:exec --only firestore,storage "node --test tests/rules"

import { readFileSync } from 'node:fs';
import { after, before, describe, it } from 'node:test';
import {
  assertFails,
  assertSucceeds,
  initializeTestEnvironment,
} from '@firebase/rules-unit-testing';
import { ref, uploadBytes, getBytes, deleteObject } from 'firebase/storage';

let testEnv;

const asAdmin = () => testEnv.authenticatedContext('admin1', { admin: true }).storage();
const asMember = () => testEnv.authenticatedContext('bob', { email: 'bob@example.com' }).storage();
const asAnon = () => testEnv.unauthenticatedContext().storage();

const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0xff, 0xd9]);
const meta = { contentType: 'image/jpeg' };

before(async () => {
  testEnv = await initializeTestEnvironment({
    projectId: 'vmsna-storage-rules-test',
    storage: {
      rules: readFileSync(new URL('../../storage.rules', import.meta.url), 'utf8'),
      host: '127.0.0.1',
      port: 9199,
    },
  });
});

after(async () => { await testEnv?.cleanup(); });

describe('album photo files', () => {
  it('lets an admin upload the full and thumbnail JPEGs', async () => {
    await assertSucceeds(uploadBytes(ref(asAdmin(), 'albums/a1/p1/full.jpg'), jpeg, meta));
    await assertSucceeds(uploadBytes(ref(asAdmin(), 'albums/a1/p1/thumb.jpg'), jpeg, meta));
  });

  it('refuses uploads from members and the public', async () => {
    await assertFails(uploadBytes(ref(asMember(), 'albums/a1/p2/full.jpg'), jpeg, meta));
    await assertFails(uploadBytes(ref(asAnon(), 'albums/a1/p2/full.jpg'), jpeg, meta));
  });

  it('refuses other file names, other types and oversized files', async () => {
    await assertFails(uploadBytes(ref(asAdmin(), 'albums/a1/p3/payload.html'), jpeg, { contentType: 'text/html' }));
    await assertFails(uploadBytes(ref(asAdmin(), 'albums/a1/p3/full.jpg'), jpeg, { contentType: 'image/png' }));
    const big = new Uint8Array(5 * 1024 * 1024 + 1);
    await assertFails(uploadBytes(ref(asAdmin(), 'albums/a1/p3/full.jpg'), big, meta));
  });

  it('refuses writes outside the album tree', async () => {
    await assertFails(uploadBytes(ref(asAdmin(), 'other/full.jpg'), jpeg, meta));
  });

  it('gives no read access through the SDK to anyone but admins', async () => {
    await assertFails(getBytes(ref(asAnon(), 'albums/a1/p1/full.jpg')));
    await assertFails(getBytes(ref(asMember(), 'albums/a1/p1/full.jpg')));
    await assertSucceeds(getBytes(ref(asAdmin(), 'albums/a1/p1/full.jpg')));
  });

  it('lets only admins delete', async () => {
    await assertFails(deleteObject(ref(asMember(), 'albums/a1/p1/thumb.jpg')));
    await assertSucceeds(deleteObject(ref(asAdmin(), 'albums/a1/p1/thumb.jpg')));
  });
});
