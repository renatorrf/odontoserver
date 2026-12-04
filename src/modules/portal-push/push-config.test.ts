import { createECDH } from 'node:crypto';
import assert from 'node:assert/strict';
import test from 'node:test';
import { isPushEndpoint, readVapidConfig } from './push-config';

test('accepts only HTTPS endpoints at supported push providers, including Apple subdomains', () => {
  for (const endpoint of [
    'https://fcm.googleapis.com/fcm/send/test',
    'https://web.push.apple.com/Qa',
    'https://regional.web.push.apple.com/Qa',
  ]) assert.ok(isPushEndpoint(endpoint));
  for (const endpoint of [
    'http://web.push.apple.com/Qa',
    'https://web.push.apple.com:5000/Qa',
    'https://web.push.apple.com.example.org/Qa',
    'https://example.org@web.push.apple.com/Qa',
    'https://notpush.apple.com/Qa',
  ]) assert.equal(isPushEndpoint(endpoint), false);
});

test('requires a matching VAPID key pair and a valid contact', () => {
  const key = createECDH('prime256v1');
  const makeKeys = () => {
    key.generateKeys();
    return {
      VAPID_PUBLIC_KEY: key.getPublicKey().toString('base64url'),
      VAPID_PRIVATE_KEY: Buffer.from(key.getPrivateKey().toString('hex').padStart(64, '0'), 'hex').toString('base64url'),
      VAPID_SUBJECT: 'mailto:contato@example.com',
    };
  };
  const env = makeKeys();
  assert.equal(readVapidConfig(env)?.publicKey, env.VAPID_PUBLIC_KEY);
  const aliases = { PUSH_VAPID_PUBLIC_KEY: env.VAPID_PUBLIC_KEY, PUSH_VAPID_PRIVATE_KEY: env.VAPID_PRIVATE_KEY,
    PUSH_VAPID_SUBJECT: env.VAPID_SUBJECT };
  assert.deepEqual(readVapidConfig(aliases), readVapidConfig(env));
  assert.equal(readVapidConfig({ ...aliases, VAPID_PUBLIC_KEY: env.VAPID_PUBLIC_KEY }), null);
  assert.equal(readVapidConfig({ ...env, VAPID_SUBJECT: 'https://localhost' }), null);
  assert.equal(readVapidConfig({ ...env, VAPID_PRIVATE_KEY: makeKeys().VAPID_PRIVATE_KEY }), null);
  assert.equal(readVapidConfig({}), null);
});
