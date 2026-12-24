// From frontend run node scripts/test-passkey-signals.cjs with Node 22+.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const ts = require('typescript');
require.extensions['.ts'] = (mod, filename) => {
  const { outputText } = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  });
  mod._compile(outputText, filename);
};
const { authenticateWebPlatformAuth, registerWebPasskey } = require('../src/utils/webBiometric.ts');
const { signalAccepted, signalRevoked } = require('../src/utils/passkeySignals.ts');
const rpId = 'password.colorsdev.tech';
const userId = 'AQI';
const credentialId = 'AwQ';
const accepted = { enabled: true, accepted: { [userId]: [credentialId, 'BQY'] } };
const calls = [];
const provider = {
  isUserVerifyingPlatformAuthenticatorAvailable: async () => true,
  signalAllAcceptedCredentials: async options => calls.push(options),
  signalUnknownCredential: async options => calls.push(options),
};
global.window = { PublicKeyCredential: provider, isSecureContext: true, location: { hostname: rpId } };
global.PublicKeyCredential = provider;
const buffer = new Uint8Array([3, 4]).buffer;
const credential = {
  id: credentialId, rawId: buffer, type: 'public-key',
  response: { userHandle: new Uint8Array([1, 2]).buffer, clientDataJSON: buffer,
    attestationObject: buffer, authenticatorData: buffer, signature: buffer },
};
const credentials = { get: async () => credential, create: async () => credential };
Object.defineProperty(navigator, 'credentials', { value: credentials });
let status = 200;
let code;
global.fetch = async path => {
  if (/\/(options|create)$/.test(path)) {
    return Response.json({ ticket: 'fixture', options: { challenge: 'AQI', user: { id: userId } } });
  }
  if (!status) throw new Error('offline');
  return Response.json(status === 200 ? { email: 'demo@example.invalid', ...accepted }
    : { code, detail: 'request failed' }, { status });
};

async function run() {
  const signal = { rpId, userId, allAcceptedCredentialIds: [credentialId, 'BQY'] };
  await registerWebPasskey('fixture');
  assert.equal(await authenticateWebPlatformAuth(), 'demo@example.invalid');
  assert.deepEqual(calls.splice(0), [signal, signal]);
  for (status of [0, 400, 401, 403, 408, 429, 500]) {
    code = status === 400 ? undefined : 'unknown_credential';
    await assert.rejects(authenticateWebPlatformAuth());
  }
  assert.deepEqual(calls, []);
  status = 400;
  code = 'unknown_credential';
  await assert.rejects(registerWebPasskey('fixture'));
  assert.deepEqual(calls, []);
  await assert.rejects(authenticateWebPlatformAuth());
  assert.deepEqual(calls.splice(0), [{ rpId, credentialId }]);
  credentials.get = async () => { throw new DOMException('cancelled', 'NotAllowedError'); };
  await assert.rejects(authenticateWebPlatformAuth());
  signalAccepted({ enabled: true, accepted: { [userId]: [] } });
  signalAccepted({ enabled: true, accepted: { [userId]: [credentialId, '*'] } });
  signalRevoked({ enabled: true, revokedHandles: [userId] });
  window.location.hostname = 'localhost';
  signalAccepted(accepted);
  window.location.hostname = rpId;
  assert.deepEqual(calls, []);
  signalRevoked({ enabled: false, revokedHandles: [userId] });
  assert.deepEqual(calls.splice(0), [{ rpId, userId, allAcceptedCredentialIds: [] }]);
  status = 200;
  credentials.get = async () => credential;
  for (const support of [{}, { signalAllAcceptedCredentials: async () => { throw new Error('rate limit'); } }]) {
    window.PublicKeyCredential = support;
    assert.equal(await authenticateWebPlatformAuth(), 'demo@example.invalid');
  }
  console.log('Passkey signals OK');
}
run().catch(error => { console.error(error); process.exitCode = 1; });
