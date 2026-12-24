import { passkeyRequest, UnknownPasskeyError } from '../services/api';
import { signalAccepted, signalUnknown } from './passkeySignals';

function decode(value: string) {
  const b64 = value.replace(/-/g, '+').replace(/_/g, '/');
  return Uint8Array.from(atob(b64.padEnd(Math.ceil(b64.length / 4) * 4, '=')), c => c.charCodeAt(0));
}

function encode(buf: ArrayBuffer) {
  let str = '';
  new Uint8Array(buf).forEach(b => { str += String.fromCharCode(b); });
  return btoa(str).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export async function isWebPlatformAuthAvailable() {
  if (typeof window === 'undefined' || !window.isSecureContext || !window.PublicKeyCredential ||
      !navigator.credentials) return false;
  try {
    return await PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable();
  } catch { return false; }
}

function describe(error: any): Error {
  if (error?.name === 'InvalidStateError') return new Error('Hai già una passkey su questo dispositivo.');
  if (error?.name === 'NotAllowedError' || error?.name === 'AbortError')
    return new Error('Operazione annullata o passkey non disponibile. Puoi usare la password master.');
  if (error?.name === 'NotSupportedError' || error?.name === 'SecurityError')
    return new Error('Apri Password Manager in un browser aggiornato con il blocco schermo attivo.');
  return new Error(error?.message || 'Operazione non riuscita.');
}

export async function registerWebPasskey(password: string, label = '') {
  if (!await isWebPlatformAuthAvailable()) throw new Error('Attiva lo sblocco del dispositivo e usa un browser che supporti le passkey.');
  try {
    const { ticket, options } = await passkeyRequest('/create', { master_password: password, label });
    const key = await navigator.credentials.create({ publicKey: {
      ...options, challenge: decode(options.challenge),
      user: { ...options.user, id: decode(options.user.id) },
      excludeCredentials: (options.excludeCredentials ?? []).map((item: any) => ({...item, id: decode(item.id)})),
    } }) as PublicKeyCredential | null;
    if (!key) throw new Error('Registrazione annullata.');
    const answer = key.response as AuthenticatorAttestationResponse;
    const registered = await passkeyRequest('/register', { ticket, credential: {
      id: key.id, rawId: encode(key.rawId), type: key.type,
      response: { clientDataJSON: encode(answer.clientDataJSON), attestationObject: encode(answer.attestationObject) },
    } });
    signalAccepted(registered);
  } catch (error) { throw describe(error); }
}

export async function authenticateWebPlatformAuth(): Promise<string> {
  try {
    const { ticket, options } = await passkeyRequest('/options', {});
    const key = await navigator.credentials.get({ publicKey: {
      ...options, challenge: decode(options.challenge),
    } }) as PublicKeyCredential | null;
    if (!key) throw new Error('Accesso annullato.');
    const answer = key.response as AuthenticatorAssertionResponse;
    const verified = await passkeyRequest('/verify', { ticket, credential: {
      id: key.id, rawId: encode(key.rawId), type: key.type,
      response: {
        clientDataJSON: encode(answer.clientDataJSON), authenticatorData: encode(answer.authenticatorData),
        signature: encode(answer.signature), userHandle: answer.userHandle ? encode(answer.userHandle) : null,
      },
    } }).catch((error: unknown) => {
      if (error instanceof UnknownPasskeyError) signalUnknown(key.id);
      throw error;
    });
    signalAccepted(verified);
    return verified.email;
  } catch (error) { throw describe(error); }
}
