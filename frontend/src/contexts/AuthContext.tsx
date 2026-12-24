import { Platform } from 'react-native';
import { currentUser, revokeSession, onExpiry } from '@/src/services/api';
import React, { createContext, useContext, useState, useEffect, useRef } from 'react';
import { storage } from '@/src/utils/storage';
import * as LocalAuthentication from 'expo-local-authentication';
import { api, passkeyRequest } from '../services/api';
import { signalAccepted, signalRevoked } from '../utils/passkeySignals';

interface AuthContextType {
  isAuthenticated: boolean;
  isSetup: boolean;
  isCheckingSetup: boolean;
  isBiometricEnabled: boolean;
  userEmail: string;
  login: (email: string, password: string) => Promise<void>;
  logout: () => Promise<void>;
  setupMasterPassword: (email: string, password: string) => Promise<void>;
  checkSetup: () => Promise<void>;
  enableBiometric: (confirmation?: string, label?: string) => Promise<void>;
  disableBiometric: (confirmation?: string, credential?: string) => Promise<void>;
  authenticateWithBiometric: () => Promise<void>;
}

const AuthContext = createContext<AuthContextType | undefined>(undefined);

export const AuthProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  // The opt-in native biometric flow uses the OS keychain. Browsers only get an HttpOnly cookie.
  const nativeSecret = useRef<string | null>(null);
  useEffect(() => {
    onExpiry(() => {
      nativeSecret.current = null;
      setIsAuthenticated(false);
    });
    return () => onExpiry(undefined);
  }, []);
  const [isAuthenticated, setIsAuthenticated] = useState(false);
  const [isSetup, setIsSetup] = useState(false);
  const [isCheckingSetup, setIsCheckingSetup] = useState(true);
  const [isBiometricEnabled, setIsBiometricEnabled] = useState(false);
  const [userEmail, setUserEmail] = useState('');
  const biometricAuthInFlight = useRef<Promise<void> | null>(null);

  useEffect(() => {
    initializeAuth();
  }, []);

  const initializeAuth = async () => {
    await checkSetup();
    await restoreSession();
    if (Platform.OS !== "web") await checkBiometricEnabled();
    setIsCheckingSetup(false);
  };

  const restoreSession = async () => {
    if (Platform.OS !== 'web') return;
    try {
      sessionStorage.removeItem('pm_master_password');
      sessionStorage.removeItem('pm_user_email');
      localStorage.removeItem('pm_webauthn_cred_id');
    } catch { /* storage disabled */ }
    await storage.secureRemove('master_password');
    await storage.secureRemove('user_email');
    await storage.removeItem('biometric_enabled');
    const email = await currentUser().catch(() => null);
    if (email) {
      // A fresh start, including a standalone PWA, must not bypass an enrolled passkey.
      const keys = await passkeyRequest().catch(() => null);
      if (!keys || keys.enabled) {
        await revokeSession().catch(() => undefined);
        return;
      }
      setUserEmail(email);
      setIsAuthenticated(true);
    }
  };

  const checkSetup = async () => {
    let lastError: any = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const result = await api.checkSetup();
        setIsSetup(result.is_setup);
        // Do not prefill from API (checkSetup returns no email for multi-user).
        return;
      } catch (error) {
        lastError = error;
        await new Promise((resolve) => setTimeout(resolve, 300));
      }
    }
    console.error('Error checking setup after retries:', lastError);
  };

  const checkBiometricEnabled = async () => {
    try {
      const enabled = await storage.getItem<string>('biometric_enabled', 'false');
      setIsBiometricEnabled(enabled === 'true');
    } catch (error) {
      console.error('Error checking biometric:', error);
    }
  };

  const setupMasterPassword = async (email: string, password: string) => {
    try {
      await api.setupMasterPassword(email, password);
      nativeSecret.current = Platform.OS === 'web' ? null : password;
      setUserEmail(email);
      setIsAuthenticated(true);
      setIsSetup(true);
    } catch (error) {
      throw error;
    }
  };

  const login = async (email: string, password: string) => {
    try {
      await api.login(email, password);
      if (Platform.OS === 'web') {
        const keys = await passkeyRequest();
        setIsBiometricEnabled(keys.enabled);
        signalAccepted(keys);
      }
      nativeSecret.current = Platform.OS === 'web' ? null : password;
      setUserEmail(email);
      setIsAuthenticated(true);
    } catch (error) {
      throw error;
    }
  };

  const logout = async () => {
    await revokeSession();
    nativeSecret.current = null;
    setIsAuthenticated(false);
  };

  const enableBiometric = async (confirmation?: string, label?: string) => {
    if (!isAuthenticated || !userEmail) {
      throw new Error('Accedi prima di abilitare la biometrica');
    }

    if (Platform.OS === 'web') {
      const { registerWebPasskey } = await import('../utils/webBiometric');
      await registerWebPasskey(confirmation ?? '', label);
      setIsBiometricEnabled(true);
      return;
    }
    if (!nativeSecret.current) throw new Error('Accedi di nuovo con la password master.');
    const hasHardware = await LocalAuthentication.hasHardwareAsync();
    const isEnrolled = await LocalAuthentication.isEnrolledAsync();

    if (hasHardware && isEnrolled) {
      await storage.secureSet('master_password', nativeSecret.current);
      await storage.secureSet('user_email', userEmail);
      await storage.setItem('biometric_enabled', 'true');
      setIsBiometricEnabled(true);
      return;
    }

    throw new Error('Biometria non disponibile sul dispositivo.');
  };

  const disableBiometric = async (confirmation?: string, credential?: string) => {
    if (Platform.OS === 'web') {
      const revoked = await passkeyRequest(credential ? '/remove' : '/revoke', { master_password: confirmation, credential_id: credential });
      signalAccepted(revoked);
      signalRevoked(revoked);
      setIsBiometricEnabled(revoked.enabled);
      return;
    }
    await storage.secureSet('master_password', '');
    await storage.secureSet('user_email', '');
    await storage.setItem('biometric_enabled', 'false');
    setIsBiometricEnabled(false);
  };

  const authenticateWithBiometric = async () => {
    // Dedupe concurrent prompts (e.g. Strict Mode / overlapping Login effects).
    if (biometricAuthInFlight.current) {
      return biometricAuthInFlight.current;
    }

    const authPromise = (async () => {
      if (Platform.OS === 'web') {
        const { authenticateWebPlatformAuth } = await import('../utils/webBiometric');
        const email = await authenticateWebPlatformAuth();
        setUserEmail(email);
        setIsBiometricEnabled(true);
        setIsAuthenticated(true);
        return;
      }
      const hasHardware = await LocalAuthentication.hasHardwareAsync();
      const isEnrolled = await LocalAuthentication.isEnrolledAsync();

      let verified = false;

      if (hasHardware && isEnrolled) {
        const result = await LocalAuthentication.authenticateAsync({
          promptMessage: 'Sblocca Password Manager',
          fallbackLabel: 'Usa Password Master',
        });
        verified = result.success;
      }

      if (!verified) {
        throw new Error('Autenticazione biometrica fallita o annullata');
      }

      const savedPassword = await storage.secureGet('master_password', null);
      const savedEmail = await storage.secureGet('user_email', null);
      if (savedPassword && savedEmail) {
        try {
          await login(savedEmail, savedPassword);
        } catch (error) {
          await storage.secureSet('master_password', '');
          await storage.secureSet('user_email', '');
          await storage.setItem('biometric_enabled', 'false');
          setIsBiometricEnabled(false);
          throw new Error(
            'La password è stata cambiata. Accedi con la nuova password master e ri-abilita la biometrica.',
          );
        }
      } else {
        await storage.setItem('biometric_enabled', 'false');
        setIsBiometricEnabled(false);
        throw new Error('Nessuna credenziale salvata. Accedi con la password master.');
      }
    })();

    biometricAuthInFlight.current = authPromise;
    try {
      await authPromise;
    } finally {
      if (biometricAuthInFlight.current === authPromise) {
        biometricAuthInFlight.current = null;
      }
    }
  };

  return (
    <AuthContext.Provider
      value={{
        isAuthenticated,
        isSetup,
        isCheckingSetup,
        isBiometricEnabled,
        userEmail,
        login,
        logout,
        setupMasterPassword,
        checkSetup,
        enableBiometric,
        disableBiometric,
        authenticateWithBiometric
      }}
    >
      {children}
    </AuthContext.Provider>
  );
};

export const useAuth = () => {
  const context = useContext(AuthContext);
  if (!context) {
    throw new Error('useAuth must be used within AuthProvider');
  }
  return context;
};
