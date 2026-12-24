// WebAuthn signals are hints. They must never block login or revoke a server key.
type Accepted = { rpId: string; userId: string; allAcceptedCredentialIds: string[] };
type Signals = {
  signalAllAcceptedCredentials?: (options: Accepted) => Promise<void>;
  signalUnknownCredential?: (options: { rpId: string; credentialId: string }) => Promise<void>;
};

const RP = 'password.colorsdev.tech';
const valid = (value: unknown): value is string =>
  typeof value === 'string' && /^[A-Za-z0-9_-]{1,1400}$/.test(value);

async function notify(signal: (provider: Signals) => Promise<void> | undefined) {
  try {
    if (typeof window === 'undefined' || !window.isSecureContext || window.location.hostname !== RP) return;
    if (window.PublicKeyCredential) await signal(window.PublicKeyCredential as unknown as Signals);
  } catch {
    // The device or provider can decline a signal, including when rate-limited.
  }
}

// Only use complete, nonempty lists from authenticated responses. Never filter
// individual IDs from a malformed list: omission could hide a working passkey.
export function signalAccepted(result: { enabled?: boolean; accepted?: Record<string, string[]> }) {
  if (result?.enabled !== true || !result.accepted) return;
  for (const [userId, ids] of Object.entries(result.accepted)) {
    if (!valid(userId) || !Array.isArray(ids) || !ids.length || !ids.every(valid)) continue;
    void notify(provider => provider.signalAllAcceptedCredentials?.({
      rpId: RP, userId, allAcceptedCredentialIds: ids,
    }));
  }
}

// An empty list is only valid after the user confirmed a successful revocation.
export function signalRevoked(result: { enabled?: boolean; revokedHandles?: string[] }) {
  if (result?.enabled !== false || !Array.isArray(result.revokedHandles)) return;
  for (const userId of result.revokedHandles) {
    if (valid(userId)) void notify(provider => provider.signalAllAcceptedCredentials?.({
      rpId: RP, userId, allAcceptedCredentialIds: [],
    }));
  }
}

export function signalUnknown(credentialId: string) {
  if (valid(credentialId)) void notify(provider => provider.signalUnknownCredential?.({
    rpId: RP, credentialId,
  }));
}
