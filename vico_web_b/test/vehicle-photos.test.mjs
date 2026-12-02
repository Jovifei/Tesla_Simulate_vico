import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import test from 'node:test';
import {LIVE_VEHICLES} from '../src/vehicle-controls.mjs';
import {VEHICLE_PHOTOS} from '../src/vehicle-photos.mjs';

test('each live vehicle has photo and showroom WebPs and visible credit data', async () => {
  assert.deepEqual(Object.keys(VEHICLE_PHOTOS).sort(), [...LIVE_VEHICLES].sort());
  for (const [key, photo] of Object.entries(VEHICLE_PHOTOS)) {
    for (const folder of ['vehicles', 'showroom']) {
      const bytes = await readFile(new URL('../assets/' + folder + '/' + key + '.webp', import.meta.url));
      assert.equal(bytes.toString('ascii', 0, 4), 'RIFF', key);
      assert.equal(bytes.toString('ascii', 8, 12), 'WEBP', key);
    }
    assert.ok(Number.isSafeInteger(photo.width) && photo.width > 0, key);
    assert.ok(Number.isSafeInteger(photo.height) && photo.height > 0, key);
    for (const field of ['title', 'author', 'license', 'changes']) assert.ok(photo[field]?.trim(), key + ' ' + field);
    for (const field of ['sourceUrl', 'licenseUrl']) assert.equal(new URL(photo[field]).protocol, 'https:', key + ' ' + field);
  }
});
