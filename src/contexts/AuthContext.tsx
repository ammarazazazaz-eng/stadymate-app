import React, { createContext, useContext, useEffect, useRef, useState } from 'react';
import {
  createUserWithEmailAndPassword,
  onAuthStateChanged,
  reload,
  sendEmailVerification,
  signInWithEmailAndPassword,
  signInWithPopup,
  signOut as firebaseSignOut,
  updateProfile,
  User,
} from 'firebase/auth';
import {
  collection,
  doc,
  getDoc,
  onSnapshot,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
} from 'firebase/firestore';
import {
  auth,
  db,
  googleProvider,
  handleFirestoreError,
  OperationType,
  testConnection,
} from '../lib/firebase';
import { AppNotification, UserPrivateSettings, UserPublicProfile } from '../types/studymate';
import { assetUrl } from '../lib/runtimeConfig';
import { useThemeAndI18n } from './ThemeAndI18nContext';

function toMillis(val: unknown): number {
  if (!val) return 0;
  if (typeof val === 'object' && val !== null && 'toMillis' in val && typeof (val as { toMillis: () => number }).toMillis === 'function') {
    return (val as { toMillis: () => number }).toMillis();
  }
  const d = new Date(val as string | number);
  return Number.isNaN(d.getTime()) ? 0 : d.getTime();
}

export const STUDYROOM_EMAIL_DOMAIN = '@studyroom.local';

export function cleanStudyUsername(rawUsername: string): string {
  return rawUsername.trim().replace(/\s+/g, ' ').slice(0, 40);
}

export function isValidStudyUsername(rawUsername: string): boolean {
  const cleaned = cleanStudyUsername(rawUsername);
  if (cleaned.length < 2 || cleaned.length > 40) return false;
  const letterOrDigitMatches = cleaned.match(/[\p{L}\p{N}]/gu) || [];
  return letterOrDigitMatches.length >= 2;
}

export function isInternalStudyEmail(email?: string | null): boolean {
  return Boolean(email && email.toLowerCase().endsWith(STUDYROOM_EMAIL_DOMAIN));
}

export function usernameToInternalEmail(rawUsername: string): string {
  const compact = rawUsername.trim().replace(/\s+/g, '').toLowerCase();
  if (/^[a-z0-9._-]+$/.test(compact)) {
    const safeLocal = compact.replace(/^\.+|\.+$/g, '').replace(/\.{2,}/g, '.');
    if (safeLocal.length >= 1) {
      return `${safeLocal.slice(0, 60)}${STUDYROOM_EMAIL_DOMAIN}`;
    }
  }
  const bytes = new TextEncoder().encode(compact);
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('').slice(0, 56);
  return `u_${hex || 'student'}${STUDYROOM_EMAIL_DOMAIN}`;
}

function deriveNameParts(
  user: User,
  nameOverride?: { name?: string; firstName?: string; lastName?: string }
): { name: string; firstName: string; lastName: string; username: string } {
  const fullOverride = (nameOverride?.name || '').trim().slice(0, 60);
  if (fullOverride) {
    const parts = fullOverride.split(/\s+/).filter(Boolean);
    const firstName = (parts[0] || 'Scholar').slice(0, 40);
    const lastName = parts.slice(1).join(' ').slice(0, 40);
    const username = fullOverride.slice(0, 40);
    return {
      name: fullOverride,
      firstName,
      lastName,
      username: username.length >= 2 ? username : 'Scholar',
    };
  }

  const overrideFirst = (nameOverride?.firstName || '').trim().slice(0, 40);
  const overrideLast = (nameOverride?.lastName || '').trim().slice(0, 40);
  if (overrideFirst || overrideLast) {
    const combined = [overrideFirst, overrideLast].filter(Boolean).join(' ').trim().slice(0, 60);
    return {
      name: combined || 'Scholar',
      firstName: overrideFirst || 'Scholar',
      lastName: overrideLast,
      username: combined.length >= 2 ? combined.slice(0, 40) : 'Scholar',
    };
  }

  const emailLocal = user.email?.split('@')[0] || '';
  const safeEmailFallback = isInternalStudyEmail(user.email)
    ? emailLocal.startsWith('u_')
      ? 'Scholar'
      : emailLocal
    : emailLocal;
  const rawDisplay = (user.displayName || safeEmailFallback || 'Scholar').trim();
  const parts = rawDisplay.split(/\s+/).filter(Boolean);
  const firstName = (parts[0] || 'Scholar').slice(0, 40);
  const lastName = parts.slice(1).join(' ').slice(0, 40);
  const combined = [firstName, lastName].filter(Boolean).join(' ').trim().slice(0, 60);
  return {
    name: combined || 'Scholar',
    firstName,
    lastName,
    username: combined.length >= 2 ? combined.slice(0, 40) : 'Scholar',
  };
}

interface AuthContextValue {
  firebaseUser: User | null;
  profile: UserPublicProfile | null;
  privateSettings: UserPrivateSettings | null;
  notifications: AppNotification[];
  unreadNotificationsCount: number;
  authReady: boolean;
  isVerified: boolean;
  signInWithGoogle: () => Promise<void>;
  signInWithUsername: (username: string, password: string) => Promise<void>;
  signUpWithUsername: (username: string, password: string) => Promise<void>;
  sendVerificationEmail: () => Promise<void>;
  refreshUserVerification: () => Promise<boolean>;
  signOut: () => Promise<void>;
  getIdToken: () => Promise<string | null>;
  updateUserProfile: (patch: Partial<UserPublicProfile>) => Promise<void>;
  updatePrivateSettings: (patch: Partial<UserPrivateSettings>) => Promise<void>;
}

const AuthContext = createContext<AuthContextValue | null>(null);

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [firebaseUser, setFirebaseUser] = useState<User | null>(null);
  const [profile, setProfile] = useState<UserPublicProfile | null>(null);
  const [privateSettings, setPrivateSettings] = useState<UserPrivateSettings | null>(null);
  const [notifications, setNotifications] = useState<AppNotification[]>([]);
  const [authReady, setAuthReady] = useState(false);
  const pendingUsernameByEmailRef = useRef<Map<string, string>>(new Map());
  const { setThemeMode, setLanguage, setDateFormat, setReducedMotion, language } = useThemeAndI18n();

  useEffect(() => {
    testConnection();
  }, []);

  const ensureUserDocuments = async (
    user: User,
    registrationData?: { name?: string; firstName?: string; lastName?: string; phone?: string }
  ) => {
    const publicRef = doc(db, 'users', user.uid);
    const privateRef = doc(db, 'users', user.uid, 'private', 'settings');
    const detectedTz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
    const pendingName = user.email ? pendingUsernameByEmailRef.current.get(user.email.toLowerCase()) : undefined;
    const effectiveRegistration =
      registrationData?.name || !pendingName
        ? registrationData
        : { ...registrationData, name: pendingName };
    const { name, firstName, lastName, username } = deriveNameParts(user, effectiveRegistration);
    const cleanPhone = (effectiveRegistration?.phone || '').trim().slice(0, 30);
    const visibleEmail = isInternalStudyEmail(user.email) ? '' : (user.email || '').slice(0, 160);

    try {
      const publicSnap = await getDoc(publicRef);
      if (!publicSnap.exists()) {
        const initialProfile: Record<string, unknown> = {
          uid: user.uid,
          username,
          name,
          firstName,
          lastName,
          avatarUrl: (user.photoURL || assetUrl('src/assets/images/avatar_scholar_showcase_1796245667798.jpg')).slice(0, 500),
          country: 'International',
          region: 'Global',
          city: '',
          university: '',
          fieldOfStudy: 'General Studies',
          languages: ['English'],
          bio: 'Focused learner collaborating on STUDYMATE.',
          studyGoals: 'Complete 2 focused Pomodoro sessions daily.',
          studySchedule: 'Flexible',
          timezone: detectedTz.slice(0, 64),
          regionalCommunity: 'Global Scholars',
          totalHours: 0,
          totalPoints: 0,
          completedSessions: 0,
          streakDays: 0,
          longestStreak: 0,
          level: 'Beginner',
          badges: [],
          hideFromLeaderboard: false,
          showActivityToFriends: true,
          onlineStatus: 'online',
          lastSessionId: '',
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        };
        await setDoc(publicRef, initialProfile);
      } else {
        const existingPublic = publicSnap.data() as Partial<UserPublicProfile>;
        const patch: Record<string, unknown> = {};
        if (effectiveRegistration?.name && (existingPublic.username === 'Scholar' || !existingPublic.username)) {
          patch.username = username;
          patch.name = name;
          patch.firstName = firstName;
          patch.lastName = lastName;
        } else {
          if (!existingPublic.name && existingPublic.username) {
            patch.name = existingPublic.username.slice(0, 60);
          }
          if (!existingPublic.firstName && existingPublic.username) {
            const splitExisting = existingPublic.username.trim().split(/\s+/).filter(Boolean);
            patch.firstName = (splitExisting[0] || firstName).slice(0, 40);
            patch.lastName = (splitExisting.slice(1).join(' ') || lastName).slice(0, 40);
          }
        }
        if (Object.keys(patch).length > 0) {
          patch.updatedAt = serverTimestamp();
          await updateDoc(publicRef, patch);
        }
      }

      const privSnap = await getDoc(privateRef);
      if (!privSnap.exists()) {
        const initialPrivate: Record<string, unknown> = {
          uid: user.uid,
          name,
          firstName,
          lastName,
          phone: cleanPhone,
          email: visibleEmail,
          dailyGoalMinutes: 60,
          dndEnabled: false,
          dndStartHour: 22,
          dndEndHour: 7,
          allowImportantRemindersInDnd: true,
          preferredLanguage: language || 'en',
          dateFormat: 'DD/MM/YYYY',
          themeMode: 'system',
          reducedMotion: false,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        };
        await setDoc(privateRef, initialPrivate);
      } else {
        const existingPrivate = privSnap.data() as Partial<UserPrivateSettings>;
        const patch: Record<string, unknown> = {};
        if ((!existingPrivate.name || existingPrivate.name === 'Scholar') && name && name !== 'Scholar') patch.name = name;
        if ((!existingPrivate.firstName || existingPrivate.firstName === 'Scholar') && firstName && firstName !== 'Scholar') patch.firstName = firstName;
        if (existingPrivate.lastName === undefined && lastName) patch.lastName = lastName;
        if (!existingPrivate.phone && cleanPhone) patch.phone = cleanPhone;
        if (!existingPrivate.email && visibleEmail) patch.email = visibleEmail;
        if (Object.keys(patch).length > 0) {
          patch.updatedAt = serverTimestamp();
          await updateDoc(privateRef, patch);
        }
      }
    } catch (err) {
      handleFirestoreError(err, OperationType.WRITE, `users/${user.uid}`);
    }
  };

  useEffect(() => {
    let unsubPublic: (() => void) | null = null;
    let unsubPrivate: (() => void) | null = null;
    let unsubNotifs: (() => void) | null = null;

    const unsubAuth = onAuthStateChanged(auth, async (user) => {
      if (unsubPublic) unsubPublic();
      if (unsubPrivate) unsubPrivate();
      if (unsubNotifs) unsubNotifs();

      setFirebaseUser(user);

      if (!user) {
        setProfile(null);
        setPrivateSettings(null);
        setNotifications([]);
        setAuthReady(true);
        return;
      }

      await ensureUserDocuments(user);

      const publicPath = `users/${user.uid}`;
      unsubPublic = onSnapshot(
        doc(db, 'users', user.uid),
        (snap) => {
          if (snap.exists()) {
            setProfile(snap.data() as UserPublicProfile);
          }
          setAuthReady(true);
        },
        (err) => {
          handleFirestoreError(err, OperationType.GET, publicPath);
        }
      );

      const privatePath = `users/${user.uid}/private/settings`;
      unsubPrivate = onSnapshot(
        doc(db, 'users', user.uid, 'private', 'settings'),
        (snap) => {
          if (snap.exists()) {
            const data = snap.data() as UserPrivateSettings;
            setPrivateSettings(data);
            if (data.themeMode) setThemeMode(data.themeMode);
            if (data.preferredLanguage) setLanguage(data.preferredLanguage);
            if (data.dateFormat) setDateFormat(data.dateFormat);
            if (typeof data.reducedMotion === 'boolean') setReducedMotion(data.reducedMotion);
          }
        },
        (err) => {
          handleFirestoreError(err, OperationType.GET, privatePath);
        }
      );

      // Single-field where query sorted client-side to avoid missing composite index failures
      const notifQuery = query(
        collection(db, 'notifications'),
        where('recipientUid', '==', user.uid)
      );
      unsubNotifs = onSnapshot(
        notifQuery,
        (snap) => {
          const list = snap.docs
            .map((d) => d.data() as AppNotification)
            .sort((a, b) => toMillis(b.createdAt) - toMillis(a.createdAt));
          setNotifications(list);
        },
        (err) => {
          handleFirestoreError(err, OperationType.LIST, 'notifications');
        }
      );
    });

    return () => {
      unsubAuth();
      if (unsubPublic) unsubPublic();
      if (unsubPrivate) unsubPrivate();
      if (unsubNotifs) unsubNotifs();
    };
  }, []);

  const signInWithGoogle = async () => {
    const cred = await signInWithPopup(auth, googleProvider);
    await ensureUserDocuments(cred.user);
  };

  const signInWithUsername = async (username: string, password: string) => {
    const trimmed = username.trim();
    const loginEmail = trimmed.includes('@') ? trimmed : usernameToInternalEmail(trimmed);
    const cred = await signInWithEmailAndPassword(auth, loginEmail, password);
    await ensureUserDocuments(cred.user);
  };

  const signUpWithUsername = async (username: string, password: string) => {
    const displayUsername = cleanStudyUsername(username);
    const internalEmail = usernameToInternalEmail(displayUsername);
    pendingUsernameByEmailRef.current.set(internalEmail.toLowerCase(), displayUsername);

    try {
      const cred = await createUserWithEmailAndPassword(auth, internalEmail, password);
      try {
        await updateProfile(cred.user, { displayName: displayUsername });
      } catch {
        // Non-fatal display name update
      }
      await ensureUserDocuments(cred.user, { name: displayUsername });
    } finally {
      pendingUsernameByEmailRef.current.delete(internalEmail.toLowerCase());
    }
  };

  const sendVerificationEmail = async () => {
    if (auth.currentUser && !isInternalStudyEmail(auth.currentUser.email)) {
      await sendEmailVerification(auth.currentUser);
    }
  };

  const refreshUserVerification = async (): Promise<boolean> => {
    if (!auth.currentUser) return false;
    if (isInternalStudyEmail(auth.currentUser.email)) return true;
    await reload(auth.currentUser);
    const refreshed = auth.currentUser;
    setFirebaseUser({ ...refreshed } as User);
    return Boolean(refreshed.emailVerified);
  };

  const signOut = async () => {
    if (auth.currentUser && profile) {
      try {
        await updateDoc(doc(db, 'users', auth.currentUser.uid), {
          onlineStatus: 'offline',
          updatedAt: serverTimestamp(),
        });
      } catch {
        // Ignore signout presence error
      }
    }
    await firebaseSignOut(auth);
  };

  const getIdToken = async () => {
    if (!auth.currentUser) return null;
    return auth.currentUser.getIdToken();
  };

  const updateUserProfile = async (patch: Partial<UserPublicProfile>) => {
    if (!auth.currentUser) return;
    const allowed: Record<string, unknown> = { updatedAt: serverTimestamp() };
    const safeKeys: Array<keyof UserPublicProfile> = [
      'username',
      'name',
      'firstName',
      'lastName',
      'avatarUrl',
      'country',
      'region',
      'city',
      'university',
      'fieldOfStudy',
      'languages',
      'bio',
      'studyGoals',
      'studySchedule',
      'timezone',
      'regionalCommunity',
      'hideFromLeaderboard',
      'showActivityToFriends',
      'onlineStatus',
    ];
    for (const k of safeKeys) {
      if (patch[k] !== undefined) allowed[k] = patch[k];
    }

    if (patch.name !== undefined) {
      const cleanName = patch.name.trim().slice(0, 60);
      const parts = cleanName.split(/\s+/).filter(Boolean);
      allowed.name = cleanName;
      allowed.firstName = (parts[0] || '').slice(0, 40);
      allowed.lastName = parts.slice(1).join(' ').slice(0, 40);
      if (patch.username === undefined && cleanName.length >= 2) {
        allowed.username = cleanName.slice(0, 40);
      }
    } else if (patch.firstName !== undefined || patch.lastName !== undefined) {
      const nextFirst = (patch.firstName ?? profile?.firstName ?? '').trim().slice(0, 40);
      const nextLast = (patch.lastName ?? profile?.lastName ?? '').trim().slice(0, 40);
      allowed.firstName = nextFirst;
      allowed.lastName = nextLast;
      const combined = [nextFirst, nextLast].filter(Boolean).join(' ').trim().slice(0, 60);
      if (combined) allowed.name = combined;
      if (patch.username === undefined && combined.length >= 2) {
        allowed.username = combined.slice(0, 40);
      }
    }

    try {
      await updateDoc(doc(db, 'users', auth.currentUser.uid), allowed);

      if (allowed.name !== undefined || allowed.firstName !== undefined || allowed.lastName !== undefined) {
        const privPatch: Record<string, unknown> = { updatedAt: serverTimestamp() };
        if (allowed.name !== undefined) privPatch.name = allowed.name;
        if (allowed.firstName !== undefined) privPatch.firstName = allowed.firstName;
        if (allowed.lastName !== undefined) privPatch.lastName = allowed.lastName;
        await updateDoc(doc(db, 'users', auth.currentUser.uid, 'private', 'settings'), privPatch).catch(() => {});
      }

      if (typeof allowed.username === 'string' && allowed.username.trim().length >= 2) {
        await updateProfile(auth.currentUser, { displayName: allowed.username.trim().slice(0, 40) }).catch(() => {});
      }
    } catch (err) {
      handleFirestoreError(err, OperationType.UPDATE, `users/${auth.currentUser.uid}`);
    }
  };

  const updatePrivateSettings = async (patch: Partial<UserPrivateSettings>) => {
    if (!auth.currentUser) return;
    const allowed: Record<string, unknown> = { updatedAt: serverTimestamp() };
    const safeKeys: Array<keyof UserPrivateSettings> = [
      'name',
      'phone',
      'dailyGoalMinutes',
      'dndEnabled',
      'dndStartHour',
      'dndEndHour',
      'allowImportantRemindersInDnd',
      'preferredLanguage',
      'dateFormat',
      'themeMode',
      'reducedMotion',
    ];
    for (const k of safeKeys) {
      if (patch[k] !== undefined) allowed[k] = patch[k];
    }
    try {
      await updateDoc(doc(db, 'users', auth.currentUser.uid, 'private', 'settings'), allowed);
    } catch (err) {
      handleFirestoreError(err, OperationType.UPDATE, `users/${auth.currentUser.uid}/private/settings`);
    }
  };

  const unreadNotificationsCount = notifications.filter((n) => !n.read).length;

  return (
    <AuthContext.Provider
      value={{
        firebaseUser,
        profile,
        privateSettings,
        notifications,
        unreadNotificationsCount,
        authReady,
        isVerified: Boolean(firebaseUser?.emailVerified || isInternalStudyEmail(firebaseUser?.email)),
        signInWithGoogle,
        signInWithUsername,
        signUpWithUsername,
        sendVerificationEmail,
        refreshUserVerification,
        signOut,
        getIdToken,
        updateUserProfile,
        updatePrivateSettings,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used inside AuthProvider');
  return ctx;
}
