import React, { useEffect, useRef, useState } from 'react';
import { motion, AnimatePresence } from 'motion/react';
import { useTranslation } from 'react-i18next';
import { Lottie } from 'lottie-react';
import {
  BookOpen,
  Bot,
  Calculator,
  CalendarClock,
  Check,
  Code2,
  Copy,
  Download,
  FileSearch,
  FileText,
  FileUp,
  GraduationCap,
  HelpCircle,
  History,
  Languages,
  Layers,
  ListChecks,
  Plus,
  RefreshCw,
  RotateCcw,
  Send,
  Sparkles,
  Square,
  Target,
  Terminal,
  Trash2,
  X,
} from 'lucide-react';
import {
  collection,
  deleteDoc,
  doc,
  onSnapshot,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
} from 'firebase/firestore';
import { useAuth } from '../contexts/AuthContext';
import { useThemeAndI18n } from '../contexts/ThemeAndI18nContext';
import { useToast } from '../contexts/ToastContext';
import { db, handleFirestoreError, makeSafeId, OperationType } from '../lib/firebase';
import { exportAiNotesPdf } from '../lib/pdfExport';
import {
  AiClientError,
  AiRequestPhase,
  callAiAssistantStream,
  getLocalizedAiErrorMessage,
  StudentLevel,
} from '../lib/aiClient';
import { AI_ORBIT_LOTTIE } from '../lib/lottiePresets';
import { MotionButton, MotionCard } from '../components/MotionPrimitives';
import { RichAcademicMessage } from '../components/RichAcademicMessage';
import { AiConversation, AiTurn, PageRoute } from '../types/studymate';

const AI_TOOL_DEFS = [
  { id: 'assistant', icon: Bot, color: 'text-[#725CFF] bg-[#725CFF]/10' },
  { id: 'homework', icon: BookOpen, color: 'text-[#23C6B7] bg-[#23C6B7]/10' },
  { id: 'math', icon: Calculator, color: 'text-[#FFB86B] bg-[#FFB86B]/15' },
  { id: 'programming', icon: Terminal, color: 'text-[#2ECC91] bg-[#2ECC91]/10' },
  { id: 'code_explain', icon: Code2, color: 'text-[#725CFF] bg-[#725CFF]/10' },
  { id: 'summarize', icon: FileText, color: 'text-[#23C6B7] bg-[#23C6B7]/10' },
  { id: 'pdf', icon: FileSearch, color: 'text-[#FFB547] bg-[#FFB547]/15' },
  { id: 'quiz', icon: ListChecks, color: 'text-[#2ECC91] bg-[#2ECC91]/10' },
  { id: 'flashcards', icon: Layers, color: 'text-[#725CFF] bg-[#725CFF]/10' },
  { id: 'plan', icon: CalendarClock, color: 'text-[#23C6B7] bg-[#23C6B7]/10' },
  { id: 'translate', icon: Languages, color: 'text-[#FFB86B] bg-[#FFB86B]/15' },
] as const;

function toMillis(val: unknown): number {
  if (!val) return 0;
  if (typeof val === 'object' && val !== null && 'toMillis' in val && typeof (val as { toMillis: () => number }).toMillis === 'function') {
    return (val as { toMillis: () => number }).toMillis();
  }
  const d = new Date(val as string | number);
  return Number.isNaN(d.getTime()) ? 0 : d.getTime();
}

interface AiAssistantPageProps {
  onNavigate?: (route: PageRoute) => void;
}

export function AiAssistantPage({ onNavigate }: AiAssistantPageProps) {
  const { t } = useTranslation();
  const { firebaseUser, profile, isVerified, getIdToken } = useAuth();
  const { language, reducedMotion } = useThemeAndI18n();
  const { showToast, confirmDialog } = useToast();

  const [conversations, setConversations] = useState<AiConversation[]>([]);
  const [activeConvId, setActiveConvId] = useState<string | null>(null);
  const [mode, setMode] = useState<string>('assistant');
  const [studentLevel, setStudentLevel] = useState<StudentLevel>('high_school');
  const [targetLanguage, setTargetLanguage] = useState<string>('Arabic');
  const [prompt, setPrompt] = useState('');
  const [turns, setTurns] = useState<AiTurn[]>([]);
  const [streamingReply, setStreamingReply] = useState('');
  const [phase, setPhase] = useState<AiRequestPhase>('idle');
  const [retryInfo, setRetryInfo] = useState<{ attempt: number; maxAttempts: number }>({ attempt: 1, maxAttempts: 2 });
  const [error, setError] = useState('');
  const [canRetry, setCanRetry] = useState(false);
  const [copiedTurnIdx, setCopiedTurnIdx] = useState<number | null>(null);
  const [attachment, setAttachment] = useState<{
    mimeType: string;
    dataBase64: string;
    fileName: string;
  } | null>(null);

  const abortRef = useRef<AbortController | null>(null);
  const lastSubmissionRef = useRef<{ prompt: string; mode: string; attachment: typeof attachment } | null>(null);
  const scrollEndRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  useEffect(() => {
    try {
      const raw = sessionStorage.getItem('studymate_ai_prefill');
      if (raw) {
        sessionStorage.removeItem('studymate_ai_prefill');
        const data = JSON.parse(raw) as { subject?: string; studyGoal?: string; roomName?: string; mode?: string };
        if (data.mode) setMode(data.mode);
        const parts = [data.subject, data.studyGoal].filter(Boolean);
        if (parts.length > 0) {
          setPrompt(`${parts.join(' — ')}: `);
          window.setTimeout(() => textareaRef.current?.focus(), 120);
        }
      }
    } catch {
      // Ignore malformed session handoff
    }
  }, []);

  useEffect(() => {
    if (!firebaseUser) return;
    const q = query(collection(db, 'aiConversations'), where('uid', '==', firebaseUser.uid));
    const unsub = onSnapshot(
      q,
      (snap) => {
        const list = snap.docs
          .map((d) => d.data() as AiConversation)
          .sort((a, b) => toMillis(b.updatedAt) - toMillis(a.updatedAt));
        setConversations(list);
      },
      (err) => handleFirestoreError(err, OperationType.LIST, 'aiConversations')
    );
    return () => unsub();
  }, [firebaseUser?.uid]);

  useEffect(() => {
    scrollEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [turns.length, streamingReply]);

  const isBusy = phase === 'connecting' || phase === 'retrying' || phase === 'streaming';

  const handleFileUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    if (file.size > 8 * 1024 * 1024) {
      setError(t('ai.fileTooLarge'));
      return;
    }
    setError('');
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result || '');
      const base64 = result.includes(',') ? result.split(',')[1] : result;
      setAttachment({
        mimeType: file.type || 'text/plain',
        dataBase64: base64,
        fileName: file.name,
      });
    };
    reader.readAsDataURL(file);
  };

  const runAiRequest = async (
    submissionPrompt: string,
    submissionMode: string,
    submissionAttachment: typeof attachment,
    appendUserTurn: boolean,
    overrideTurns?: AiTurn[]
  ) => {
    if ((!submissionPrompt.trim() && !submissionAttachment) || isBusy) return;
    setError('');
    setCanRetry(false);
    setStreamingReply('');
    lastSubmissionRef.current = {
      prompt: submissionPrompt,
      mode: submissionMode,
      attachment: submissionAttachment,
    };

    const userTurn: AiTurn = {
      role: 'user',
      content: submissionAttachment
        ? `[${submissionAttachment.fileName}] ${submissionPrompt.trim() || 'Analyze this study material.'}`
        : submissionPrompt.trim(),
      timestamp: new Date().toISOString(),
    };

    const startingTurns = overrideTurns ?? turns;
    const baseTurns = appendUserTurn ? [...startingTurns, userTurn] : startingTurns;
    if (appendUserTurn || overrideTurns) {
      setTurns(baseTurns);
    }

    const controller = new AbortController();
    abortRef.current = controller;

    try {
      const token = await getIdToken();
      if (!token) throw { status: 401, code: 'UNAUTHENTICATED', message: 'Please sign in again.', retryable: false } as AiClientError;

      const { reply } = await callAiAssistantStream({
        token,
        payload: {
          mode: submissionMode,
          prompt: submissionPrompt.trim().slice(0, 16_000),
          history: baseTurns.slice(-13, -1).map((item) => ({ role: item.role, content: item.content })),
          language,
          studentLevel,
          studentProfile: profile
            ? {
                fieldOfStudy: profile.fieldOfStudy,
                university: profile.university,
                studyGoals: profile.studyGoals,
                level: profile.level,
                languages: profile.languages,
              }
            : undefined,
          targetLanguage: submissionMode === 'translate' ? targetLanguage : undefined,
          attachment: submissionAttachment || undefined,
        },
        dedupKey: `ai:${firebaseUser?.uid}:${submissionMode}`,
        signal: controller.signal,
        onStatus: (nextPhase, detail) => {
          setPhase(nextPhase);
          if (detail?.attempt) {
            setRetryInfo({ attempt: detail.attempt, maxAttempts: detail.maxAttempts || 2 });
          }
        },
        onChunk: (accumulated) => {
          setStreamingReply(accumulated);
        },
      });

      const aiTurn: AiTurn = {
        role: 'assistant',
        content: reply,
        timestamp: new Date().toISOString(),
      };
      const updatedTurns = [...baseTurns, aiTurn].slice(-100);
      setTurns(updatedTurns);
      setStreamingReply('');
      setPrompt('');
      setAttachment(null);
      setPhase('done');

      if (firebaseUser && isVerified) {
        if (activeConvId) {
          await updateDoc(doc(db, 'aiConversations', activeConvId), {
            mode: submissionMode,
            messages: updatedTurns,
            updatedAt: serverTimestamp(),
          });
        } else {
          const newId = makeSafeId('aiconv');
          const title = (userTurn.content || 'AI Session').slice(0, 80);
          await setDoc(doc(db, 'aiConversations', newId), {
            id: newId,
            uid: firebaseUser.uid,
            title,
            mode: submissionMode,
            messages: updatedTurns,
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          });
          setActiveConvId(newId);
        }
      }
    } catch (err) {
      const normalized = err as AiClientError;
      setStreamingReply('');
      if (normalized?.code === 'CANCELLED') {
        setPhase('cancelled');
        setCanRetry(true);
        return;
      }
      setPhase('error');
      const localized = getLocalizedAiErrorMessage(
        normalized?.status !== undefined
          ? normalized
          : { status: 500, code: 'AI_ERROR', message: err instanceof Error ? err.message : t('common.errorGeneric'), retryable: true },
        language
      );
      setError(localized);
      setCanRetry(normalized?.retryable !== false);
    } finally {
      abortRef.current = null;
    }
  };

  const handleAsk = (e: React.FormEvent) => {
    e.preventDefault();
    void runAiRequest(prompt, mode, attachment, true);
  };

  const handleCancel = () => {
    abortRef.current?.abort();
  };

  const handleRetry = () => {
    if (lastSubmissionRef.current) {
      const { prompt: p, mode: m, attachment: a } = lastSubmissionRef.current;
      // Last user turn is already in `turns`, so don't duplicate it if it matches
      const lastTurn = turns[turns.length - 1];
      const shouldAppend = !(lastTurn && lastTurn.role === 'user' && lastTurn.content.includes(p.trim()));
      void runAiRequest(p, m, a, shouldAppend);
    } else {
      void runAiRequest(prompt, mode, attachment, true);
    }
  };

  const handleCopyAnswer = async (text: string, idx: number) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedTurnIdx(idx);
      window.setTimeout(() => setCopiedTurnIdx((prev) => (prev === idx ? null : prev)), 1800);
    } catch {
      // Ignore clipboard failure
    }
  };

  const handleQuickAction = (actionKey: 'simpler' | 'stepByStep' | 'exercise' | 'checkWork') => {
    const actionPrompt = t(`ai.quickActions.${actionKey}Prompt`);
    if (actionKey === 'checkWork' || turns.length === 0) {
      setPrompt(actionPrompt);
      textareaRef.current?.focus();
      return;
    }
    if (!isBusy) {
      void runAiRequest(actionPrompt, mode, null, true);
    }
  };

  const handleRegenerateLatest = () => {
    if (isBusy || turns.length < 2) return;
    const lastTurn = turns[turns.length - 1];
    const prevUserTurn = turns[turns.length - 2];
    if (lastTurn.role !== 'assistant' || prevUserTurn.role !== 'user') return;
    const trimmedTurns = turns.slice(0, -1);
    void runAiRequest(prevUserTurn.content, mode, null, false, trimmedTurns);
  };

  const handleSaveAsStudyGoal = async (turnIdx: number) => {
    if (!firebaseUser || !isVerified) return;
    const relatedUserPrompt =
      turnIdx > 0 && turns[turnIdx - 1]?.role === 'user'
        ? turns[turnIdx - 1].content
        : turns[turnIdx]?.content || 'AI Study Topic';
    const cleanTitle = relatedUserPrompt.replace(/\s+/g, ' ').trim().slice(0, 110);
    const goalId = makeSafeId('goal');
    await setDoc(doc(db, 'studyGoals', goalId), {
      id: goalId,
      uid: firebaseUser.uid,
      title: cleanTitle || 'AI Study Review',
      subject: profile?.fieldOfStudy?.slice(0, 60) || t(`ai.modes.${mode}.name`).slice(0, 60),
      targetMinutes: 45,
      completedMinutes: 0,
      status: 'active',
      dueDate: new Date().toISOString().slice(0, 10),
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
    showToast(t('ai.goalSaved'), 'success');
  };

  const handleExportPdf = () => {
    if (turns.length === 0) return;
    const body = turns
      .map((turn) => `${turn.role === 'user' ? 'Student' : 'STUDYMATE AI'}:\n${turn.content}`)
      .join('\n\n----------------------------------------\n\n');
    exportAiNotesPdf(`STUDYMATE — ${t(`ai.modes.${mode}.name`)}`, body);
    showToast(t('ai.exportPdfBtn'), 'success');
  };

  const statusText =
    phase === 'connecting'
      ? t('ai.statusConnecting')
      : phase === 'retrying'
      ? t('ai.statusRetrying', { attempt: retryInfo.attempt, max: retryInfo.maxAttempts })
      : phase === 'streaming'
      ? t('ai.statusStreaming')
      : phase === 'done'
      ? t('ai.statusDone')
      : phase === 'cancelled'
      ? t('ai.statusCancelled')
      : phase === 'error'
      ? t('ai.statusError')
      : t('ai.statusIdle');

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h2 className="text-2xl font-bold tracking-tight">{t('ai.title')}</h2>
          <p className="text-sm text-slate-500 dark:text-slate-400">{t('ai.subtitle')}</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {onNavigate && (
            <MotionButton
              onClick={() => onNavigate('planner')}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold rounded-xl sm-glass-card hover:border-[#23C6B7]/50"
            >
              <Target className="w-3.5 h-3.5 text-[#23C6B7]" />
              <span>{t('ai.openPlanner')}</span>
            </MotionButton>
          )}
          <MotionButton
            onClick={() => {
              if (isBusy) handleCancel();
              setActiveConvId(null);
              setTurns([]);
              setAttachment(null);
              setError('');
              setPhase('idle');
            }}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold rounded-xl sm-glass-card hover:border-[#725CFF]/40"
          >
            <Plus className="w-3.5 h-3.5" />
            <span>{t('ai.newChat')}</span>
          </MotionButton>
          <MotionButton
            onClick={handleExportPdf}
            disabled={turns.length === 0}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold rounded-xl bg-[#725CFF] text-white hover:bg-[#5e48eb] disabled:opacity-50"
          >
            <Download className="w-3.5 h-3.5" />
            <span>{t('ai.exportPdfBtn')}</span>
          </MotionButton>
        </div>
      </div>

      {/* 11 Interactive AI Tool Cards */}
      <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-2.5">
        {AI_TOOL_DEFS.map((tool) => {
          const Icon = tool.icon;
          const active = mode === tool.id;
          return (
            <motion.button
              key={tool.id}
              type="button"
              whileHover={{ y: -2, scale: 1.015 }}
              whileTap={{ scale: 0.98 }}
              transition={{ type: 'spring', stiffness: 420, damping: 24 }}
              onClick={() => setMode(tool.id)}
              className={`p-3 rounded-2xl border text-start transition-all flex flex-col gap-1.5 ${
                active
                  ? 'border-[#725CFF] bg-[#725CFF]/15 dark:bg-[#725CFF]/25 shadow-sm ring-1 ring-[#725CFF]/40 backdrop-blur-md'
                  : 'sm-glass-card sm-glass-card-hover'
              }`}
            >
              <div className={`w-7 h-7 rounded-xl flex items-center justify-center ${tool.color}`}>
                <Icon className="w-4 h-4" />
              </div>
              <div className="text-xs font-bold truncate">{t(`ai.modes.${tool.id}.name`)}</div>
              <div className="text-[10px] text-slate-500 dark:text-slate-400 line-clamp-1">
                {t(`ai.modes.${tool.id}.desc`)}
              </div>
            </motion.button>
          );
        })}
      </div>

      <div className="grid lg:grid-cols-12 gap-5">
        {/* Saved History Sidebar */}
        <MotionCard className="lg:col-span-3 rounded-2xl sm-glass-card p-4 space-y-3 max-h-[240px] lg:max-h-[600px] overflow-y-auto">
          <div className="flex items-center gap-2 text-xs font-semibold text-slate-500">
            <History className="w-3.5 h-3.5 text-[#725CFF]" />
            <span>{t('ai.savedHistory')} ({conversations.length})</span>
          </div>
          {conversations.length === 0 ? (
            <p className="text-xs text-slate-400">{t('ai.noHistory')}</p>
          ) : (
            <div className="space-y-2">
              {conversations.map((c) => (
                <div
                  key={c.id}
                  className={`p-2.5 rounded-xl border text-xs flex items-center justify-between gap-2 cursor-pointer transition-colors ${
                    activeConvId === c.id
                      ? 'border-[#725CFF] bg-[#725CFF]/10'
                      : 'border-slate-200 dark:border-slate-800 hover:bg-slate-50 dark:hover:bg-slate-800/50'
                  }`}
                  onClick={() => {
                    setActiveConvId(c.id);
                    setMode(c.mode || 'assistant');
                    setTurns(c.messages || []);
                    setError('');
                  }}
                >
                  <div className="min-w-0">
                    <div className="font-semibold truncate">{c.title}</div>
                    <div className="text-[10px] text-slate-500">{t(`ai.modes.${c.mode}.name`, { defaultValue: c.mode })}</div>
                  </div>
                  <button
                    onClick={async (e) => {
                      e.stopPropagation();
                      const ok = await confirmDialog({
                        title: t('common.delete'),
                        message: t('ai.deleteConvConfirm'),
                        danger: true,
                      });
                      if (ok) {
                        await deleteDoc(doc(db, 'aiConversations', c.id));
                        if (activeConvId === c.id) {
                          setActiveConvId(null);
                          setTurns([]);
                        }
                      }
                    }}
                    className="p-1 text-slate-400 hover:text-[#FF647C] shrink-0"
                    aria-label={t('common.delete')}
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>
              ))}
            </div>
          )}
        </MotionCard>

        {/* Main Streaming Chat Workspace */}
        <MotionCard delay={0.05} className="sm-chat-workspace lg:col-span-9 rounded-2xl sm-glass-card flex flex-col min-h-[480px] h-[72dvh] lg:h-[640px] overflow-hidden">
          <div className="px-3.5 sm:px-4 py-2.5 border-b border-slate-200/70 dark:border-slate-700/60 flex flex-wrap items-center justify-between gap-2.5 bg-white/35 dark:bg-slate-900/35">
            <div className="flex items-center gap-2 text-xs font-semibold min-w-0">
              <Sparkles className="w-4 h-4 text-[#725CFF] shrink-0" />
              <span className="truncate">{t(`ai.modes.${mode}.name`)}</span>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <div className="flex items-center gap-1.5 text-xs">
                <GraduationCap className="w-3.5 h-3.5 text-[#23C6B7] shrink-0" />
                <span className="hidden sm:inline text-slate-500 dark:text-slate-400">{t('ai.studentLevelLabel')}</span>
                <select
                  value={studentLevel}
                  onChange={(e) => setStudentLevel(e.target.value as StudentLevel)}
                  aria-label={t('ai.studentLevelLabel')}
                  className="px-2 py-1 rounded-lg border border-slate-200 dark:border-slate-700 bg-white/80 dark:bg-slate-900/80 text-xs"
                >
                  <option value="middle_school">{t('ai.levels.middle_school')}</option>
                  <option value="high_school">{t('ai.levels.high_school')}</option>
                  <option value="university">{t('ai.levels.university')}</option>
                  <option value="advanced">{t('ai.levels.advanced')}</option>
                </select>
              </div>

              {mode === 'translate' && (
                <div className="flex items-center gap-1.5 text-xs">
                  <span className="text-slate-500">{t('ai.targetLanguageLabel')}</span>
                  <select
                    value={targetLanguage}
                    onChange={(e) => setTargetLanguage(e.target.value)}
                    className="px-2 py-1 rounded-lg border border-slate-200 dark:border-slate-700 bg-white/80 dark:bg-slate-900/80 text-xs"
                  >
                    <option value="Arabic">العربية</option>
                    <option value="English">English</option>
                    <option value="French">Français</option>
                    <option value="Spanish">Español</option>
                    <option value="German">Deutsch</option>
                    <option value="Italian">Italiano</option>
                    <option value="Portuguese">Português</option>
                    <option value="Turkish">Türkçe</option>
                    <option value="Chinese">中文</option>
                    <option value="Japanese">日本語</option>
                    <option value="Korean">한국어</option>
                    <option value="Russian">Русский</option>
                    <option value="Hindi">हिन्दी</option>
                    <option value="Urdu">اردو</option>
                    <option value="Indonesian">Bahasa Indonesia</option>
                    <option value="Malay">Bahasa Melayu</option>
                  </select>
                </div>
              )}

              <span
                className={`inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-[11px] font-medium ${
                  phase === 'error'
                    ? 'bg-[#FF647C]/15 text-[#FF647C]'
                    : phase === 'retrying'
                    ? 'bg-[#FFB547]/20 text-[#FFB547]'
                    : isBusy
                    ? 'bg-[#725CFF]/15 text-[#725CFF]'
                    : phase === 'done'
                    ? 'bg-[#2ECC91]/15 text-[#2ECC91]'
                    : 'bg-slate-200/70 dark:bg-slate-800 text-slate-600 dark:text-slate-300'
                }`}
              >
                {isBusy && <span className="w-1.5 h-1.5 rounded-full bg-current animate-ping" />}
                {statusText}
              </span>
            </div>
          </div>

          <div className="flex-1 overflow-y-auto p-3.5 sm:p-5 space-y-4">
            {turns.length === 0 && !streamingReply ? (
              <div className="h-full flex flex-col items-center justify-center text-center max-w-md mx-auto space-y-3 px-2">
                <div className="w-24 h-24">
                  <Lottie src={AI_ORBIT_LOTTIE} autoplay={!reducedMotion} loop={!reducedMotion} className="w-24 h-24" />
                </div>
                <h3 className="text-lg font-bold">{t('ai.emptyStateTitle')}</h3>
                <p className="text-xs text-slate-500 dark:text-slate-400 leading-relaxed">
                  {t('ai.emptyStateDesc')}
                </p>
              </div>
            ) : (
              <>
                {turns.map((turn, i) => (
                  <motion.div
                    key={i}
                    initial={reducedMotion ? false : { opacity: 0, y: 8 }}
                    animate={{ opacity: 1, y: 0 }}
                    className={`flex flex-col ${turn.role === 'user' ? 'items-end' : 'items-start'}`}
                  >
                    <div
                      className={`max-w-[94%] sm:max-w-[85%] rounded-2xl px-4 py-3 overflow-x-auto ${
                        turn.role === 'user'
                          ? 'bg-[#725CFF] text-white'
                          : 'bg-slate-100/95 dark:bg-[#1E2340] text-slate-900 dark:text-slate-100 border border-slate-200/60 dark:border-slate-700/50'
                      }`}
                    >
                      <RichAcademicMessage
                        content={turn.content}
                        isUser={turn.role === 'user'}
                        copyCodeLabel={t('ai.copyCode')}
                        copiedLabel={t('ai.copied')}
                      />
                    </div>
                    {turn.role === 'assistant' && turn.content.trim() && (
                      <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => handleCopyAnswer(turn.content, i)}
                          className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-[11px] font-medium text-slate-500 hover:text-[#725CFF] hover:bg-[#725CFF]/10 transition-colors"
                        >
                          {copiedTurnIdx === i ? (
                            <Check className="w-3 h-3 text-[#2ECC91]" />
                          ) : (
                            <Copy className="w-3 h-3" />
                          )}
                          <span>{copiedTurnIdx === i ? t('ai.copied') : t('ai.copyAnswer')}</span>
                        </button>
                        {i === turns.length - 1 && !isBusy && i > 0 && turns[i - 1]?.role === 'user' && (
                          <button
                            type="button"
                            onClick={handleRegenerateLatest}
                            className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-[11px] font-medium text-slate-500 hover:text-[#725CFF] hover:bg-[#725CFF]/10 transition-colors"
                          >
                            <RotateCcw className="w-3 h-3" />
                            <span>{t('ai.regenerate')}</span>
                          </button>
                        )}
                        {isVerified && (
                          <button
                            type="button"
                            onClick={() => handleSaveAsStudyGoal(i)}
                            className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-[11px] font-medium text-slate-500 hover:text-[#23C6B7] hover:bg-[#23C6B7]/10 transition-colors"
                          >
                            <Target className="w-3 h-3" />
                            <span>{t('ai.saveGoal')}</span>
                          </button>
                        )}
                      </div>
                    )}
                  </motion.div>
                ))}

                {streamingReply && (
                  <div className="flex justify-start">
                    <div className="max-w-[94%] sm:max-w-[85%] rounded-2xl px-4 py-3 bg-slate-100/95 dark:bg-[#1E2340] text-slate-900 dark:text-slate-100 border border-[#725CFF]/35 overflow-x-auto">
                      <RichAcademicMessage
                        content={streamingReply}
                        copyCodeLabel={t('ai.copyCode')}
                        copiedLabel={t('ai.copied')}
                      />
                      <span className="inline-block w-2 h-4 mt-1 bg-[#725CFF] animate-pulse align-middle rounded-sm" />
                    </div>
                  </div>
                )}

                {isBusy && !streamingReply && (
                  <div className="flex items-center gap-3 px-3 py-2 rounded-2xl bg-[#725CFF]/8 border border-[#725CFF]/20 w-fit text-xs font-medium text-slate-600 dark:text-slate-300">
                    <div className="w-8 h-8 shrink-0">
                      <Lottie src={AI_ORBIT_LOTTIE} autoplay={!reducedMotion} loop={!reducedMotion} className="w-8 h-8" />
                    </div>
                    <span>{statusText}</span>
                  </div>
                )}
              </>
            )}
            <div ref={scrollEndRef} />
          </div>

          <AnimatePresence>
            {error && (
              <motion.div
                initial={{ opacity: 0, y: 6 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0 }}
                className="mx-3.5 sm:mx-4 mb-2 p-3 rounded-xl bg-[#FF647C]/10 border border-[#FF647C]/30 text-xs text-[#FF647C] flex flex-wrap items-center justify-between gap-2"
              >
                <span className="font-medium flex items-center gap-2">
                  <HelpCircle className="w-4 h-4 shrink-0" />
                  <span>{error}</span>
                </span>
                {canRetry && (
                  <button
                    type="button"
                    onClick={handleRetry}
                    className="inline-flex items-center gap-1.5 px-3 py-1 rounded-lg bg-[#FF647C] text-white font-semibold hover:opacity-90 shrink-0"
                  >
                    <RefreshCw className="w-3.5 h-3.5" />
                    <span>{t('ai.retryLastBtn')}</span>
                  </button>
                )}
              </motion.div>
            )}
          </AnimatePresence>

          {/* Quick Academic Actions + Input Bar */}
          <form onSubmit={handleAsk} className="p-3 sm:p-4 border-t border-slate-200 dark:border-slate-800 space-y-2.5 bg-white/25 dark:bg-slate-900/25">
            <div className="flex items-center gap-1.5 overflow-x-auto pb-0.5">
              {(['simpler', 'stepByStep', 'exercise', 'checkWork'] as const).map((actionKey) => (
                <button
                  key={actionKey}
                  type="button"
                  disabled={isBusy}
                  onClick={() => handleQuickAction(actionKey)}
                  className="px-2.5 py-1 rounded-lg text-[11px] font-semibold whitespace-nowrap border border-slate-200/80 dark:border-slate-700/80 bg-white/60 dark:bg-slate-800/60 hover:border-[#725CFF]/60 hover:text-[#725CFF] disabled:opacity-50 transition-colors shrink-0"
                >
                  {t(`ai.quickActions.${actionKey}`)}
                </button>
              ))}
            </div>

            {attachment && (
              <div className="flex items-center justify-between px-3 py-1.5 rounded-xl bg-[#725CFF]/10 text-xs text-[#725CFF] dark:text-indigo-300">
                <span className="truncate">{attachment.fileName}</span>
                <button type="button" onClick={() => setAttachment(null)} className="text-[#FF647C] font-semibold">
                  <X className="w-4 h-4" />
                </button>
              </div>
            )}

            <div className="flex flex-col sm:flex-row sm:items-end gap-2">
              <div className="flex items-end gap-2 flex-1 min-w-0">
                <label
                  className="inline-flex items-center justify-center gap-1.5 px-3 py-2.5 text-xs font-medium rounded-xl border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer shrink-0"
                  title={t('ai.uploadFile')}
                >
                  <FileUp className="w-4 h-4 text-[#23C6B7]" />
                  <span className="hidden md:inline">{t('ai.uploadFile')}</span>
                  <input
                    type="file"
                    accept=".pdf,.png,.jpg,.jpeg,.webp,.txt,.md,.csv"
                    className="hidden"
                    onChange={handleFileUpload}
                  />
                </label>

                <textarea
                  ref={textareaRef}
                  dir="auto"
                  rows={2}
                  maxLength={16000}
                  value={prompt}
                  onChange={(e) => setPrompt(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                      e.preventDefault();
                      if ((prompt.trim() || attachment) && !isBusy) {
                        void runAiRequest(prompt, mode, attachment, true);
                      }
                    }
                  }}
                  placeholder={t('ai.promptPlaceholder')}
                  className="flex-1 min-w-0 px-3.5 py-2 text-sm rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-[#101322] resize-y min-h-[46px] max-h-[180px]"
                />
              </div>

              {isBusy ? (
                <button
                  type="button"
                  onClick={handleCancel}
                  className="px-4 py-2.5 rounded-xl bg-[#FF647C] text-white hover:opacity-90 inline-flex items-center justify-center gap-1.5 text-xs font-semibold shrink-0"
                >
                  <Square className="w-3.5 h-3.5" />
                  <span>{t('ai.cancelBtn')}</span>
                </button>
              ) : (
                <button
                  type="submit"
                  disabled={!prompt.trim() && !attachment}
                  className="px-4 py-2.5 rounded-xl bg-[#725CFF] text-white hover:bg-[#5e48eb] disabled:opacity-50 inline-flex items-center justify-center gap-1.5 text-xs font-semibold shrink-0"
                >
                  <Send className="w-4 h-4 rtl:rotate-180" />
                  <span>{t('ai.sendBtn')}</span>
                </button>
              )}
            </div>
          </form>
        </MotionCard>
      </div>
    </div>
  );
}
