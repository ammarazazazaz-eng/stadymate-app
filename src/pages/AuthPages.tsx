import React, { useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  ArrowLeft,
  BookOpen,
  CheckCircle2,
  Eye,
  EyeOff,
  Lock,
  LogIn,
  User,
  UserPlus,
} from 'lucide-react';
import { isValidStudyUsername, useAuth } from '../contexts/AuthContext';
import { useThemeAndI18n } from '../contexts/ThemeAndI18nContext';
import { useToast } from '../contexts/ToastContext';
import { AnimatedBackground } from '../components/AnimatedBackground';
import { MotionButton, MotionCard } from '../components/MotionPrimitives';
import { LanguageCode, PageRoute } from '../types/studymate';

interface AuthPagesProps {
  mode: 'signin' | 'signup';
  onNavigate: (route: PageRoute) => void;
}

export function AuthPages({ mode, onNavigate }: AuthPagesProps) {
  const { signInWithGoogle, signInWithUsername, signUpWithUsername } = useAuth();
  const { language, setLanguage } = useThemeAndI18n();
  const { showToast } = useToast();
  const { t } = useTranslation();

  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);

  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [info, setInfo] = useState('');

  const mapAuthError = (err: unknown): string => {
    const code =
      typeof err === 'object' && err !== null && 'code' in err ? String((err as { code: unknown }).code) : '';
    const message = err instanceof Error ? err.message : '';
    const combined = `${code} ${message}`;

    if (combined.includes('auth/operation-not-allowed') || combined.includes('PASSWORD_LOGIN_DISABLED')) {
      return t('auth.emailNotEnabledError');
    }
    if (combined.includes('auth/email-already-in-use') || combined.includes('EMAIL_EXISTS')) {
      return t('auth.duplicateEmailError');
    }
    if (
      combined.includes('auth/invalid-credential') ||
      combined.includes('auth/wrong-password') ||
      combined.includes('auth/user-not-found') ||
      combined.includes('INVALID_LOGIN_CREDENTIALS')
    ) {
      return t('auth.invalidCredentialsError');
    }
    if (combined.includes('auth/weak-password')) {
      return t('auth.weakPasswordError');
    }
    if (combined.includes('auth/missing-password')) {
      return t('auth.missingPasswordError');
    }
    if (combined.includes('auth/invalid-email')) {
      return t('auth.invalidEmailError');
    }
    if (combined.includes('auth/user-disabled')) {
      return t('auth.userDisabledError');
    }
    if (combined.includes('auth/too-many-requests')) {
      return t('auth.tooManyRequestsError');
    }
    if (combined.includes('auth/popup-closed-by-user') || combined.includes('auth/cancelled-popup-request')) {
      return t('auth.popupClosedError');
    }
    if (combined.includes('auth/network-request-failed')) {
      return t('auth.networkError');
    }
    return message || t('auth.authError');
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setInfo('');

    const cleanInput = username.trim();

    if (mode === 'signup') {
      if (!isValidStudyUsername(cleanInput)) {
        setError(t('auth.usernameMinError'));
        return;
      }
    } else if (!cleanInput) {
      setError(t('auth.usernameMinError'));
      return;
    }

    if (!password || password.length < 6) {
      setError(t('auth.passwordMinError'));
      return;
    }

    setLoading(true);
    try {
      if (mode === 'signup') {
        await signUpWithUsername(cleanInput, password);
        setInfo(t('auth.signUpSuccessInfo'));
        showToast(t('auth.signUpSuccessInfo'), 'success');
        onNavigate('dashboard');
      } else {
        await signInWithUsername(cleanInput, password);
        showToast(t('auth.signInSuccessInfo'), 'success');
        onNavigate('dashboard');
      }
    } catch (err: unknown) {
      setError(mapAuthError(err));
    } finally {
      setLoading(false);
    }
  };

  const handleGoogle = async () => {
    setError('');
    setInfo('');
    setLoading(true);
    try {
      await signInWithGoogle();
      onNavigate('dashboard');
    } catch (err: unknown) {
      setError(mapAuthError(err));
    } finally {
      setLoading(false);
    }
  };

  const switchMode = (target: 'signin' | 'signup') => {
    setError('');
    setInfo('');
    onNavigate(target);
  };

  return (
    <div className="relative min-h-screen bg-transparent text-slate-900 dark:text-slate-100 flex flex-col">
      <AnimatedBackground variant="auth" />

      <header className="relative z-10 h-16 px-4 sm:px-6 border-b sm-glass-chrome flex items-center justify-between">
        <button
          onClick={() => onNavigate('landing')}
          className="inline-flex items-center gap-2 text-sm font-medium text-slate-700 dark:text-slate-200 hover:text-[#725CFF] transition-colors"
        >
          <ArrowLeft className="w-4 h-4 rtl:rotate-180" />
          <span>{t('auth.backHome')}</span>
        </button>

        <div className="flex items-center gap-3">
          <select
            aria-label={t('settings.languageLabel')}
            value={language}
            onChange={(e) => setLanguage(e.target.value as LanguageCode)}
            className="px-2.5 py-1 text-xs font-semibold rounded-xl border border-slate-300/70 dark:border-slate-700/80 bg-white/80 dark:bg-slate-900/70 backdrop-blur-md"
          >
            <option value="en">EN</option>
            <option value="ar">العربية</option>
            <option value="fr">FR</option>
          </select>
          <div className="flex items-center gap-2 font-extrabold text-base">
            <BookOpen className="w-4 h-4 text-[#725CFF]" />
            <span>{t('common.brand')}</span>
          </div>
        </div>
      </header>

      <div className="relative z-10 flex-1 flex items-center justify-center p-4 sm:p-6">
        <MotionCard className="w-full max-w-md sm-glass-modal rounded-2xl p-6 sm:p-8 space-y-6">
          {/* Quick Mode Switcher Tabs */}
          <div className="grid grid-cols-2 p-1 rounded-xl bg-slate-200/70 dark:bg-slate-800/70">
            <button
              type="button"
              onClick={() => switchMode('signin')}
              className={`py-2 text-xs font-semibold rounded-lg transition-all ${
                mode === 'signin'
                  ? 'bg-white dark:bg-slate-900 text-[#725CFF] dark:text-white shadow-sm'
                  : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
              }`}
            >
              {t('auth.signInBtn')}
            </button>
            <button
              type="button"
              onClick={() => switchMode('signup')}
              className={`py-2 text-xs font-semibold rounded-lg transition-all ${
                mode === 'signup'
                  ? 'bg-white dark:bg-slate-900 text-[#725CFF] dark:text-white shadow-sm'
                  : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
              }`}
            >
              {t('auth.signUpBtn')}
            </button>
          </div>

          <div className="space-y-1.5">
            <h1 className="text-2xl font-bold tracking-tight">
              {mode === 'signup' ? t('auth.createAccountTitle') : t('auth.welcomeBack')}
            </h1>
            <p className="text-sm text-slate-500 dark:text-slate-400">
              {mode === 'signup' ? t('auth.signUpSubtitle') : t('auth.signInSubtitle')}
            </p>
          </div>

          <form onSubmit={handleSubmit} className="space-y-4" noValidate>
            <div className="space-y-1.5">
              <label className="block text-xs font-medium text-slate-700 dark:text-slate-300">
                {mode === 'signup' ? t('auth.usernameLabel') : t('auth.usernameLoginLabel')}
              </label>
              <div className="relative">
                <User className="w-4 h-4 text-slate-400 absolute start-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  type="text"
                  required
                  minLength={2}
                  maxLength={40}
                  autoComplete="username"
                  value={username}
                  onChange={(e) => setUsername(e.target.value)}
                  placeholder={t('auth.usernamePlaceholder')}
                  className="w-full ps-9 pe-3.5 py-2.5 text-sm rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 focus:outline-none focus:ring-2 focus:ring-[#725CFF]"
                />
              </div>
            </div>

            <div className="space-y-1.5">
              <label className="block text-xs font-medium text-slate-700 dark:text-slate-300">
                {t('auth.passwordLabel')}
              </label>
              <div className="relative">
                <Lock className="w-4 h-4 text-slate-400 absolute start-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  type={showPassword ? 'text' : 'password'}
                  required
                  minLength={6}
                  autoComplete={mode === 'signup' ? 'new-password' : 'current-password'}
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder={t('auth.passwordPlaceholder')}
                  className="w-full ps-9 pe-10 py-2.5 text-sm rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 focus:outline-none focus:ring-2 focus:ring-[#725CFF]"
                />
                <button
                  type="button"
                  onClick={() => setShowPassword((v) => !v)}
                  aria-label={showPassword ? t('auth.hidePassword') : t('auth.showPassword')}
                  className="absolute end-3 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600 dark:hover:text-slate-200"
                >
                  {showPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                </button>
              </div>
              {mode === 'signup' && (
                <p className="text-[11px] text-slate-500 dark:text-slate-400 leading-relaxed">
                  {t('auth.passcodeHint')}
                </p>
              )}
            </div>

            {error && (
              <div className="p-3 rounded-xl bg-[#FF647C]/10 border border-[#FF647C]/30 text-xs text-[#d6334c] dark:text-[#ff8598] leading-relaxed">
                {error}
              </div>
            )}

            {info && (
              <div className="p-3 rounded-xl bg-[#2ECC91]/10 border border-[#2ECC91]/30 text-xs text-[#198f61] dark:text-[#5de3af] flex items-center gap-2">
                <CheckCircle2 className="w-4 h-4 shrink-0" />
                <span>{info}</span>
              </div>
            )}

            <MotionButton
              type="submit"
              disabled={loading}
              className="w-full flex items-center justify-center gap-2 px-4 py-2.5 text-sm font-semibold rounded-xl bg-[#725CFF] text-white hover:bg-[#5e48eb] transition-colors disabled:opacity-60 shadow-sm shadow-[#725CFF]/25"
            >
              {mode === 'signup' ? <UserPlus className="w-4 h-4" /> : <LogIn className="w-4 h-4" />}
              <span>
                {loading
                  ? t('auth.processing')
                  : mode === 'signup'
                  ? t('auth.signUpBtn')
                  : t('auth.signInBtn')}
              </span>
            </MotionButton>
          </form>

          <div className="relative flex items-center py-0.5">
            <div className="flex-grow border-t border-slate-200 dark:border-slate-800" />
            <span className="shrink mx-3 text-xs text-slate-400">{t('auth.orOptional')}</span>
            <div className="flex-grow border-t border-slate-200 dark:border-slate-800" />
          </div>

          <MotionButton
            type="button"
            onClick={handleGoogle}
            disabled={loading}
            className="w-full flex items-center justify-center gap-3 px-4 py-2.5 rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 hover:bg-slate-50 dark:hover:bg-slate-800 text-sm font-semibold transition-colors disabled:opacity-60"
          >
            <svg className="w-4 h-4 shrink-0" viewBox="0 0 48 48" aria-hidden="true">
              <path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z" />
              <path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z" />
              <path fill="#FBBC05" d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z" />
              <path fill="#34A853" d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z" />
            </svg>
            <span>{t('auth.continueGoogle')}</span>
          </MotionButton>

          <div className="text-center text-xs text-slate-500 dark:text-slate-400">
            {mode === 'signin' ? (
              <div>
                {t('auth.noAccount')}{' '}
                <button
                  type="button"
                  onClick={() => switchMode('signup')}
                  className="text-[#725CFF] dark:text-[#9c8cff] font-semibold hover:underline"
                >
                  {t('auth.switchToSignUp')}
                </button>
              </div>
            ) : (
              <div>
                {t('auth.hasAccount')}{' '}
                <button
                  type="button"
                  onClick={() => switchMode('signin')}
                  className="text-[#725CFF] dark:text-[#9c8cff] font-semibold hover:underline"
                >
                  {t('auth.switchToSignIn')}
                </button>
              </div>
            )}
          </div>
        </MotionCard>
      </div>
    </div>
  );
}
