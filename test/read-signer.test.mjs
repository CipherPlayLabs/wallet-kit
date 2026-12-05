import test from 'node:test';
import assert from 'node:assert/strict';
import { addressOf, matchesFreeRead, newReadKey, readNeedsSignature, signReadHeaders } from '../src/gas/client/read-signer.mjs';

const PID = 'P'.repeat(43);

test('free-reads matching and when a read needs a signature', () => {
  const list = [{ process: PID, path: '/{process}~process@1.0/now/pairbook' }];
  assert.equal(matchesFreeRead(list, `/${PID}~process@1.0/now/pairbook?v=2`), true);
  assert.equal(matchesFreeRead(list, `/${PID}~process@1.0/now/pairbook`, 'POST'), false);
  assert.equal(readNeedsSignature({ classes: { read: 0 } }, '/x/now/player-a'), false);
  assert.equal(readNeedsSignature({ classes: { read: 1 }, 'free-reads': list }, `/${PID}~process@1.0/now/player-a`), true);
});

test('a signed read: httpsig over x-read, verifiable with the key, named by its address', async () => {
  const jwk = await newReadKey();
  const path = `/${PID}~process@1.0/now/player-a`;
  const h = await signReadHeaders(jwk, path);
  const address = await addressOf(jwk.n);
  assert.equal(h['x-read'], path);
  const [name, input] = h['signature-input'].split(/=(.*)/s);
  assert.match(name, /^comm-[a-z0-9_-]{43}$/);
  assert.match(input, /^\("x-read"\);alg="rsa-pss-sha512";bundle="true";keyid="uri-did-ar-/);
  assert.ok(input.includes(`public-key="${jwk.n}"`));
  assert.ok(input.includes(`keyid="uri-did-ar-${address.toLowerCase().replace(/_/g, '-')}`));
  const sig = Uint8Array.from(atob(h.signature.split('=:')[1].slice(0, -1)), (c) => c.charCodeAt(0));
  const base = new TextEncoder().encode(`"x-read": ${path}\n"@signature-params": ${input}`);
  const pub = await crypto.subtle.importKey('jwk', { kty: 'RSA', n: jwk.n, e: jwk.e }, { name: 'RSA-PSS', hash: 'SHA-512' }, false, ['verify']);
  assert.ok(await crypto.subtle.verify({ name: 'RSA-PSS', saltLength: 64 }, pub, sig, base));
});
