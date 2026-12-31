import test from 'node:test';
import assert from 'node:assert/strict';
import {
  formatCountdown,
  formatPairingCode,
  getPairingCodeExpiryRemainingSec,
  isValidPairingCode,
  normalizePairingCode,
} from './pairing';

test('normalizes and formats pairing codes cleanly', () => {
  assert.equal(normalizePairingCode('ab-c 234'), 'ABC234');
  assert.equal(formatPairingCode('abc234'), 'ABC-234');
  assert.equal(formatPairingCode('ab'), 'AB');
  assert.equal(formatPairingCode('abc234999'), 'ABC-234');
});

test('validates unambiguous pairing code alphabet and length', () => {
  assert.equal(isValidPairingCode('ABC234'), true);
  assert.equal(isValidPairingCode('ABC-234'), true);
  assert.equal(isValidPairingCode('AB01IO'), false); // 0, 1, I, O excluded
  assert.equal(isValidPairingCode('ABC23'), false);
});

test('computes expiry remaining seconds and countdown text', () => {
  assert.equal(getPairingCodeExpiryRemainingSec(10_500, 10_000), 1);
  assert.equal(getPairingCodeExpiryRemainingSec(9_000, 10_000), 0);
  assert.equal(getPairingCodeExpiryRemainingSec(null, 10_000), 0);
  assert.equal(formatCountdown(125), '2:05');
  assert.equal(formatCountdown(-3), '0:00');
});
