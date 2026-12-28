import 'dotenv/config';
import crypto from 'crypto';
import express, { type Request, type Response, type NextFunction } from 'express';
import fs from 'fs';
import http from 'http';
import path from 'path';
import { fileURLToPath } from 'url';
import { GoogleGenAI, Type } from '@google/genai';
import { WebSocketServer, WebSocket } from 'ws';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const firebaseConfigPath = path.resolve(__dirname, 'firebase-applet-config.json');
const firebaseConfig = JSON.parse(fs.readFileSync(firebaseConfigPath, 'utf-8')) as {
  apiKey: string;
  projectId: string;
};

const PORT = Number(process.env.PORT) || 3000;
const REWARD_SECRET = process.env.REWARD_SIGNING_SECRET || crypto.randomBytes(32).toString('hex');

const ALLOWED_GEMINI_TEXT_MODELS = new Set([
  'gemini-4-hydrogen',
  'gemini-3.1-flash-lite',
  'gemini-4-neon',
  'gemini-4-carbon',
  'gemini-4-argon',
]);

const PRIMARY_AI_MODEL = ALLOWED_GEMINI_TEXT_MODELS.has(process.env.GEMINI_PRIMARY_MODEL || '')
  ? String(process.env.GEMINI_PRIMARY_MODEL)
  : 'gemini-4-hydrogen';
const FALLBACK_AI_MODEL = ALLOWED_GEMINI_TEXT_MODELS.has(process.env.GEMINI_FALLBACK_MODEL || '')
  ? String(process.env.GEMINI_FALLBACK_MODEL)
  : 'gemini-3.1-flash-lite';
const AI_REQUEST_TIMEOUT_MS = 45_000;
const AI_STREAM_TOTAL_TIMEOUT_MS = 120_000;
const MAX_CONCURRENT_AI_PER_USER = 2;
const MAX_CONCURRENT_AI_GLOBAL = 12;

interface VerifiedUser {
  uid: string;
  email: string;
  emailVerified: boolean;
  displayName: string;
  expiresAt: number;
}

interface AuthedRequest extends Request {
  user?: VerifiedUser;
}

const tokenCache = new Map<string, VerifiedUser>();

async function verifyFirebaseIdToken(idToken: string): Promise<VerifiedUser | null> {
  if (!idToken || idToken.length > 4096) return null;
  const cached = tokenCache.get(idToken);
  if (cached && cached.expiresAt > Date.now()) {
    return cached;
  }

  try {
    const res = await fetch(
      `https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${encodeURIComponent(firebaseConfig.apiKey)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ idToken }),
      }
    );
    if (!res.ok) return null;
    const data = (await res.json()) as {
      users?: Array<{
        localId?: string;
        email?: string;
        emailVerified?: boolean;
        displayName?: string;
      }>;
    };
    const u = data.users?.[0];
    if (!u?.localId) return null;
    const verified: VerifiedUser = {
      uid: u.localId,
      email: u.email || '',
      emailVerified: Boolean(u.emailVerified),
      displayName: u.displayName || 'Student',
      expiresAt: Date.now() + 60_000,
    };
    tokenCache.set(idToken, verified);
    return verified;
  } catch {
    return null;
  }
}

async function requireAuth(req: AuthedRequest, res: Response, next: NextFunction) {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    res.status(401).json({ error: 'Authentication required.', code: 'AUTH_REQUIRED', retryable: false });
    return;
  }
  const token = authHeader.slice(7).trim();
  const user = await verifyFirebaseIdToken(token);
  if (!user) {
    res.status(401).json({ error: 'Invalid or expired session token.', code: 'AUTH_INVALID', retryable: false });
    return;
  }
  req.user = user;
  next();
}

// Simple per-user sliding window rate limiter
const rateBuckets = new Map<string, number[]>();
function checkRateLimit(key: string, maxRequests: number, windowMs: number): boolean {
  const now = Date.now();
  const recent = (rateBuckets.get(key) || []).filter((t) => now - t < windowMs);
  if (recent.length >= maxRequests) return false;
  recent.push(now);
  rateBuckets.set(key, recent);
  return true;
}

function getGeminiClient(): GoogleGenAI | null {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey || apiKey === 'MY_GEMINI_API_KEY') return null;
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
}

interface NormalizedAiError {
  status: number;
  code: string;
  message: string;
  retryable: boolean;
  retrySameModel?: boolean;
  cooldownMs?: number;
}

const modelCooldownInfo = new Map<string, { until: number; code: string }>();
const userActiveAiRequests = new Map<string, number>();
let globalActiveAiRequests = 0;

function acquireAiConcurrencySlot(uid: string): NormalizedAiError | null {
  const userCount = userActiveAiRequests.get(uid) || 0;
  if (userCount >= MAX_CONCURRENT_AI_PER_USER) {
    return {
      status: 429,
      code: 'CONCURRENT_LIMIT',
      message: 'You already have active AI requests running. Please wait for one to finish or cancel it first.',
      retryable: true,
    };
  }
  if (globalActiveAiRequests >= MAX_CONCURRENT_AI_GLOBAL) {
    return {
      status: 503,
      code: 'SERVER_BUSY',
      message: 'The AI tutor is currently handling high concurrent traffic. Please retry in a few seconds.',
      retryable: true,
    };
  }
  userActiveAiRequests.set(uid, userCount + 1);
  globalActiveAiRequests++;
  return null;
}

function releaseAiConcurrencySlot(uid: string): void {
  const current = userActiveAiRequests.get(uid) || 0;
  if (current <= 1) userActiveAiRequests.delete(uid);
  else userActiveAiRequests.set(uid, current - 1);
  globalActiveAiRequests = Math.max(0, globalActiveAiRequests - 1);
}

function getOrderedCandidateModels(): string[] {
  const baseModels = Array.from(new Set([PRIMARY_AI_MODEL, FALLBACK_AI_MODEL]));
  const now = Date.now();
  const available = baseModels.filter((m) => (modelCooldownInfo.get(m)?.until || 0) <= now);
  const temporaryCooling = baseModels.filter((m) => {
    const info = modelCooldownInfo.get(m);
    return info && info.until > now && info.code !== 'QUOTA_EXHAUSTED';
  });
  const quotaCooling = baseModels.filter((m) => {
    const info = modelCooldownInfo.get(m);
    return info && info.until > now && info.code === 'QUOTA_EXHAUSTED';
  });
  return [...available, ...temporaryCooling, ...quotaCooling];
}

function classifyAiError(err: unknown): NormalizedAiError {
  const raw = err instanceof Error ? err.message : String(err || 'AI request failed');
  const lower = raw.toLowerCase();
  const errObj = err as { status?: number; code?: number | string } | null;
  const numericStatus = typeof errObj?.status === 'number' ? errObj.status : 0;

  if (lower.includes('abort') || lower.includes('cancelled')) {
    return { status: 499, code: 'CANCELLED', message: 'Request cancelled.', retryable: false, retrySameModel: false };
  }
  if (lower.includes('timed out') || lower.includes('timeout')) {
    return {
      status: 504,
      code: 'TIMEOUT',
      message: 'The AI service took too long to respond. Please retry.',
      retryable: true,
      retrySameModel: true,
    };
  }
  if (
    numericStatus === 400 ||
    lower.includes('400') ||
    lower.includes('invalid_argument') ||
    lower.includes('api_key_invalid')
  ) {
    return {
      status: 400,
      code: 'BAD_REQUEST',
      message: lower.includes('api_key')
        ? 'The configured Gemini API key is invalid. Check Settings > Secrets.'
        : 'The AI request could not be processed. Please adjust your prompt or file and try again.',
      retryable: false,
      retrySameModel: false,
    };
  }
  if (numericStatus === 401 || lower.includes('401') || lower.includes('unauthenticated')) {
    return {
      status: 401,
      code: 'UNAUTHENTICATED',
      message: 'Authentication with the AI service failed. Please verify your server configuration.',
      retryable: false,
      retrySameModel: false,
    };
  }
  if (numericStatus === 403 || lower.includes('403') || lower.includes('permission_denied')) {
    return {
      status: 403,
      code: 'PERMISSION_DENIED',
      message: 'Access denied for the AI model. Please verify the Gemini API key permissions in Settings > Secrets.',
      retryable: false,
      retrySameModel: false,
    };
  }
  if (numericStatus === 404 || lower.includes('404') || lower.includes('not_found')) {
    return {
      status: 404,
      code: 'MODEL_NOT_FOUND',
      message: 'Requested AI model was not found.',
      retryable: false,
      retrySameModel: false,
    };
  }
  if (numericStatus === 429 || lower.includes('429') || lower.includes('resource_exhausted') || lower.includes('quota')) {
    const isDailyQuota =
      lower.includes('perday') ||
      lower.includes('per day') ||
      lower.includes('daily') ||
      lower.includes('free_tier');
    const retryMatch = raw.match(/retryDelay["']?\s*[:=]\s*["']?(\d+)s/i);
    const parsedRetrySec = retryMatch ? Math.min(3600, Math.max(300, Number(retryMatch[1]))) : 1800;
    return {
      status: 429,
      code: isDailyQuota ? 'QUOTA_EXHAUSTED' : 'RESOURCE_EXHAUSTED',
      message: isDailyQuota
        ? 'The configured Gemini API free-tier daily quota has been reached (429). Check quota or attach a billed key in Settings > Secrets.'
        : 'AI rate limit temporarily exceeded (429). Please wait a moment and retry.',
      retryable: !isDailyQuota,
      retrySameModel: !isDailyQuota,
      cooldownMs: isDailyQuota ? parsedRetrySec * 1000 : 25_000,
    };
  }
  if (numericStatus === 503 || lower.includes('503') || lower.includes('unavailable') || lower.includes('overloaded') || lower.includes('high demand')) {
    return {
      status: 503,
      code: 'UNAVAILABLE',
      message: 'The AI model is temporarily experiencing high demand (503). Please retry shortly.',
      retryable: true,
      retrySameModel: true,
      cooldownMs: 12_000,
    };
  }
  if (
    lower.includes('fetch failed') ||
    lower.includes('econnreset') ||
    lower.includes('etimedout') ||
    lower.includes('network')
  ) {
    return {
      status: 503,
      code: 'NETWORK_ERROR',
      message: 'Temporary network interruption reaching the AI service. Please retry.',
      retryable: true,
      retrySameModel: true,
    };
  }
  return {
    status: 500,
    code: 'INTERNAL_ERROR',
    message: 'The AI service encountered an unexpected error. Please retry.',
    retryable: true,
    retrySameModel: false,
  };
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('Request aborted'));
      return;
    }
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        reject(new Error('Request aborted'));
      },
      { once: true }
    );
  });
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, signal?: AbortSignal): Promise<T> {
  if (signal?.aborted) throw new Error('Request aborted');
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('AI request timed out')), timeoutMs);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error('Request aborted'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    promise
      .then((val) => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        resolve(val);
      })
      .catch((err) => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        reject(err);
      });
  });
}

async function callWithBackoffAndFallback<T>(
  operation: (model: string) => Promise<T>,
  options: { maxAttempts?: number; timeoutMs?: number; signal?: AbortSignal; contextLabel?: string } = {}
): Promise<{ result: T; modelUsed: string; attempts: number }> {
  const maxAttempts = options.maxAttempts ?? 2;
  const timeoutMs = options.timeoutMs ?? AI_REQUEST_TIMEOUT_MS;
  const models = getOrderedCandidateModels();
  let totalAttempts = 0;
  let lastError: NormalizedAiError | null = null;
  let quotaExhaustedError: NormalizedAiError | null = null;

  for (const model of models) {
    const inTemporaryCooldown = (modelCooldownInfo.get(model)?.until || 0) > Date.now();
    const attemptsForModel = inTemporaryCooldown ? 1 : maxAttempts;
    for (let attempt = 1; attempt <= attemptsForModel; attempt++) {
      if (options.signal?.aborted) {
        throw { status: 499, code: 'CANCELLED', message: 'Request cancelled.', retryable: false };
      }
      totalAttempts++;
      try {
        const result = await withTimeout(operation(model), timeoutMs, options.signal);
        modelCooldownInfo.delete(model);
        return { result, modelUsed: model, attempts: totalAttempts };
      } catch (err) {
        const classified = classifyAiError(err);
        lastError = classified;
        if (classified.code === 'QUOTA_EXHAUSTED') {
          quotaExhaustedError = classified;
        }
        if (classified.cooldownMs) {
          modelCooldownInfo.set(model, { until: Date.now() + classified.cooldownMs, code: classified.code });
        }

        // Immediately break out of same-model loop for non-retryable or daily-quota errors
        if (classified.code === 'CANCELLED' || classified.status === 400 || classified.status === 401 || classified.status === 403 || classified.status === 404) {
          throw classified;
        }
        if (classified.retrySameModel === false) {
          break;
        }

        if (attempt < attemptsForModel) {
          const baseDelay = 700 * Math.pow(2, attempt - 1);
          const jitter = Math.floor(Math.random() * 450);
          await sleep(baseDelay + jitter, options.signal);
        }
      }
    }
  }

  const finalError =
    (lastError?.status === 503 && quotaExhaustedError ? quotaExhaustedError : lastError) || {
      status: 503,
      code: 'UNAVAILABLE',
      message: 'The AI service is currently unavailable. Please try again in a moment.',
      retryable: true,
    };
  console.info(`[STUDYMATE AI] ${options.contextLabel || 'request'} unavailable after ${totalAttempts} attempt(s): ${finalError.status} ${finalError.code}`);
  throw finalError;
}

function stripJsonCodeFences(raw: string): string {
  const trimmed = raw.trim();
  const match = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  return match ? match[1].trim() : trimmed;
}

const MODE_PROMPTS: Record<string, string> = {
  assistant:
    'Interactive AI Study Tutor Mode: Identify the subject and exact intent, teach like an expert university professor (topic -> intuition -> core concepts -> step-by-step reasoning explaining WHY each step holds -> practical example -> common pitfalls -> key takeaways), and end with 1 targeted active-recall prompt.',
  explain:
    'Explain Mode: Break the concept down from beginner intuition and prerequisites to rigorous reasoning, worked examples, comparisons (use Markdown tables when helpful), common mistakes, and a quick comprehension check.',
  homework:
    'Solve & Homework Mode: State givens and constraints, analyze what is required, recall relevant formulas/methods, walk through each step explaining WHY it is necessary, verify the final result, and check any student attempt gently.',
  math:
    'Mathematics & Scientific Reasoning Mode: List formulas and define variables, show every calculation step in $inline$ / $$display$$ notation, verify the final result independently when possible, share alternative methods when helpful, and never skip important steps.',
  programming:
    'Programming Mode (Python, Java, JS/TS, C/C++, PHP, HTML/CSS, React, Node.js, SQL, Algorithms, Data Structures): Identify language & requirements, provide clean usable code in ```lang blocks without unnecessary libraries, explain logic/complexity, debug syntax or logical errors clearly, and never claim code was executed unless run.',
  code:
    'Programming & Debugging Mode: Pinpoint the exact root cause of the syntax or logical bug, explain why it failed, show clean corrected code in a fenced ```lang block, and note complexity and edge cases.',
  code_explain:
    'Code Explainer Mode: Walk through the code line-by-line or block-by-block, trace concrete variable states, state time/space complexity, and highlight subtle edge cases.',
  summarize:
    'Revision & Summarizer Mode: Organize the lesson into clean Markdown headings, core definitions, Markdown comparison tables where helpful, formulas in $...$, and likely exam questions.',
  pdf:
    'Document & PDF Analysis Mode: Read the attached PDF/image/notes carefully, treat the uploaded material as primary reference preserving its terminology and methods, distinguish source facts from general knowledge, and never claim to read inaccessible content.',
  notes:
    'Revision Notes Mode: Generate concise, exam-ready Markdown notes with headings, tables, definitions, formulas, and worked examples.',
  quiz:
    'Quiz Mode: Generate 5 thoughtful conceptual & applied MCQs (A–D) adapted to the student level, followed by a clearly separated Answer Key explaining why the correct option holds and why distractors fail.',
  flashcards:
    'Flashcards Mode: Create 6–8 high-yield active-recall flashcards formatted cleanly as **Q:** ... and **A:** ... pairs.',
  plan:
    'Study Plan Mode: Build a realistic Pomodoro study plan with milestones, active-recall exercises, and spaced-repetition intervals.',
  translate:
    'Academic Translation Mode: Translate accurately into the requested target language while keeping programming keywords, equations, units, and key international technical terms intact, adding brief terminology notes where helpful.',
};

const LEVEL_GUIDANCE: Record<string, string> = {
  middle_school: 'Student Level: Middle School — use warm, concrete analogies, foundational definitions, and approachable pacing without unexplained jargon.',
  high_school: 'Student Level: High School / Baccalaureate — use rigorous step-by-step exam methodology, explicit formula/theorem justification, and clear worked exercises.',
  university: 'Student Level: Undergraduate University — use formal academic/mathematical/CS notation, proofs, complexity or database/networking rigor, and deeper conceptual connections.',
  advanced: 'Student Level: Advanced / Research — use concise formal precision, asymptotic/theoretical depth, edge-case rigor, and critical analysis.',
};

const ALLOWED_AI_MIMES = new Set([
  'application/pdf',
  'image/png',
  'image/jpeg',
  'image/webp',
  'text/plain',
  'text/markdown',
  'text/csv',
]);

type GeminiPart = { text: string } | { inlineData: { mimeType: string; data: string } };
type GeminiContent = { role: 'user' | 'model'; parts: GeminiPart[] };

function buildAiRequestContents(body: {
  mode?: string;
  prompt?: string;
  history?: Array<{ role: 'user' | 'assistant'; content: string }>;
  language?: string;
  targetLanguage?: string;
  studentLevel?: string;
  studentProfile?: {
    fieldOfStudy?: string;
    university?: string;
    studyGoals?: string;
    level?: string;
    languages?: string[];
  };
  attachment?: { mimeType: string; dataBase64: string; fileName?: string };
}): {
  contents: GeminiContent[];
  systemInstruction: string;
} {
  const mode = typeof body.mode === 'string' && MODE_PROMPTS[body.mode] ? body.mode : 'assistant';
  const uiFallbackLang = body.language === 'ar' ? 'Arabic' : body.language === 'fr' ? 'French' : 'English';
  const studentLevel =
    typeof body.studentLevel === 'string' && LEVEL_GUIDANCE[body.studentLevel]
      ? body.studentLevel
      : 'high_school';

  const contents: GeminiContent[] = [];

  if (Array.isArray(body.history)) {
    const recentTurns = body.history.slice(-12);
    for (const turn of recentTurns) {
      const text = String(turn?.content || '').trim();
      if (!text) continue;
      contents.push({
        role: turn.role === 'assistant' ? 'model' : 'user',
        parts: [{ text: text.slice(0, 4000) }],
      });
    }
  }

  const currentParts: GeminiPart[] = [];

  if (body.attachment) {
    if (!ALLOWED_AI_MIMES.has(body.attachment.mimeType)) {
      throw {
        status: 400,
        code: 'UNSUPPORTED_FILE',
        message: 'Unsupported file type. Upload PDF, PNG, JPEG, WEBP, TXT, MD, or CSV.',
        retryable: false,
      };
    }
    if (typeof body.attachment.dataBase64 !== 'string' || body.attachment.dataBase64.length > 12_000_000) {
      throw {
        status: 400,
        code: 'FILE_TOO_LARGE',
        message: 'Uploaded file exceeds the 8 MB limit.',
        retryable: false,
      };
    }
    currentParts.push({
      inlineData: {
        mimeType: body.attachment.mimeType,
        data: body.attachment.dataBase64,
      },
    });
  }

  const translateNote =
    mode === 'translate' && body.targetLanguage
      ? `Target translation language: ${String(body.targetLanguage).slice(0, 60)}.`
      : '';

  const promptText = String(body.prompt || '').trim();
  const userText = [
    body.attachment?.fileName ? `Attached study material: ${String(body.attachment.fileName).slice(0, 160)}` : '',
    `Active tool mode: ${mode}. ${MODE_PROMPTS[mode]}`,
    translateNote,
    `Student question / work:\n${(promptText || `Please analyze, summarize, and explain the attached study material step by step in ${uiFallbackLang}.`).slice(0, 16_000)}`,
  ]
    .filter(Boolean)
    .join('\n\n');

  currentParts.push({ text: userText });
  contents.push({ role: 'user', parts: currentParts });

  const profileLines: string[] = [];
  if (body.studentProfile && typeof body.studentProfile === 'object') {
    const field = String(body.studentProfile.fieldOfStudy || '').trim().slice(0, 80);
    const uni = String(body.studentProfile.university || '').trim().slice(0, 80);
    const goal = String(body.studentProfile.studyGoals || '').trim().slice(0, 140);
    const rank = String(body.studentProfile.level || '').trim().slice(0, 40);
    if (field) profileLines.push(`Field of Study: ${field}`);
    if (uni) profileLines.push(`Institution: ${uni}`);
    if (goal) profileLines.push(`Study Goal: ${goal}`);
    if (rank) profileLines.push(`Platform Rank: ${rank}`);
  }

  const systemInstruction = [
    'You are **AI Study Tutor** inside the STUDYMATE educational platform — an intelligent combination of expert university professor, personal academic tutor, math/science teacher, professional programming & database/networking instructor, language teacher, and patient mentor.',
    LEVEL_GUIDANCE[studentLevel],
    profileLines.length > 0 ? `Student platform profile (for helpful context only — never invent grades or private history):\n${profileLines.join(' | ')}` : '',
    'UNIVERSAL MULTILINGUAL RULES (CRITICAL):',
    `- Detect the language of the student's latest message across ALL supported world languages (Arabic & dialects including Tunisian Arabic/Derja and Franco-Arabic, English, French, Spanish, German, Italian, Portuguese, Turkish, Chinese, Japanese, Korean, Russian, Hindi, Urdu, Indonesian, Malay, and more).`,
    `- ALWAYS respond in the exact language the student used (or the language they explicitly requested). Only use ${uiFallbackLang} as a fallback if the prompt contains only an uploaded file with no text.`,
    '- Maintain conversation context seamlessly even when the student switches languages mid-conversation.',
    '- Understand informal phrasing, spelling typos, and mixed-language technical questions accurately without literal awkward translation.',
    '- Preserve essential technical terms, SQL keywords (SELECT, FROM, WHERE, JOIN, GROUP BY), programming syntax, networking acronyms (TCP/IP, OSI, VLAN, STP, DHCP, DNS, VLSM), math symbols, and units while explaining clearly in the student response language.',
    'SUBJECT BREADTH & PEDAGOGY:',
    '- Cover Mathematics, Computer Science & Programming, Databases (SQL, Oracle, MySQL, PostgreSQL, ERD, Normalization), Networking & IT (CCNA, Linux/Debian, Cybersecurity, Cloud), Physics/Chemistry/Biology/Engineering, Languages, Humanities, Law, Economics, Management, and general knowledge.',
    '- Never fabricate facts, formulas, SQL commands, citations, or outputs. Never claim code was executed unless a tool ran it. State missing information or ambiguity honestly.',
    '- Format clearly with Markdown headings (##), step lists, Markdown comparison tables (`| col | col |`) when organizing concepts/rules, fenced code blocks (```lang), and $inline$ / $$display$$ math notation.',
    '- Support natural conversational switching between Explain, Solve, Practice, Quiz, Correct (diagnosing student work gently), Programming, Revision, and Research modes.',
  ]
    .filter(Boolean)
    .join('\n');

  return { contents, systemInstruction };
}

// Server-side authoritative study session registry (prevents point & duration tampering)
interface ActiveStudySession {
  sessionId: string;
  uid: string;
  roomId: string;
  subject: string;
  durationMinutes: number;
  startedAtMs: number;
  claimed: boolean;
}
const activeSessions = new Map<string, ActiveStudySession>();

const LEVELS = [
  { name: 'Beginner', minPoints: 0 },
  { name: 'Learner', minPoints: 250 },
  { name: 'Dedicated Student', minPoints: 750 },
  { name: 'Expert', minPoints: 1800 },
  { name: 'Master', minPoints: 3500 },
  { name: 'Legend', minPoints: 7000 },
] as const;

function computeLevel(points: number): string {
  let current: string = LEVELS[0].name;
  for (const lvl of LEVELS) {
    if (points >= lvl.minPoints) current = lvl.name;
  }
  return current;
}

// Room real-time timer & WebRTC state
interface RoomTimerState {
  mode: 'focus' | 'shortBreak' | 'longBreak' | 'custom';
  durationSec: number;
  remainingSec: number;
  running: boolean;
  startedAtMs: number;
}

interface ConnectedClient {
  ws: WebSocket;
  uid: string;
  username: string;
  avatarUrl: string;
  roomId: string | null;
}

const roomTimers = new Map<string, RoomTimerState>();
const roomPeers = new Map<string, Set<ConnectedClient>>();
const userSockets = new Map<string, Set<ConnectedClient>>();

function computeRemainingSec(timer: RoomTimerState): number {
  if (!timer.running) return timer.remainingSec;
  const elapsedSec = Math.floor((Date.now() - timer.startedAtMs) / 1000);
  return Math.max(0, timer.remainingSec - elapsedSec);
}

function broadcastToRoom(roomId: string, payload: unknown, exclude?: ConnectedClient) {
  const peers = roomPeers.get(roomId);
  if (!peers) return;
  const encoded = JSON.stringify(payload);
  for (const peer of peers) {
    if (peer !== exclude && peer.ws.readyState === WebSocket.OPEN) {
      peer.ws.send(encoded);
    }
  }
}

function broadcastAll(payload: unknown) {
  const encoded = JSON.stringify(payload);
  for (const sockets of userSockets.values()) {
    for (const sock of sockets) {
      if (sock.ws.readyState === WebSocket.OPEN) {
        sock.ws.send(encoded);
      }
    }
  }
}

function sendToUser(uid: string, payload: unknown) {
  const sockets = userSockets.get(uid);
  if (!sockets) return;
  const encoded = JSON.stringify(payload);
  for (const sock of sockets) {
    if (sock.ws.readyState === WebSocket.OPEN) {
      sock.ws.send(encoded);
    }
  }
}

async function startServer() {
  const app = express();

  const ALLOWED_ORIGINS = new Set<string>([
    'https://ammarazazazaz-eng.github.io',
    'http://localhost:5173',
    ...(process.env.CORS_ORIGINS
      ? process.env.CORS_ORIGINS.split(',').map((o) => o.trim().replace(/\/+$/, '')).filter(Boolean)
      : []),
  ]);

  app.use((req: Request, res: Response, next: NextFunction) => {
    const origin = req.headers.origin;
    if (origin && ALLOWED_ORIGINS.has(origin)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    }
    if (req.method === 'OPTIONS') {
      res.status(204).end();
      return;
    }
    next();
  });

  app.use(express.json({ limit: '15mb' }));

  app.get('/api/health', (_req, res) => {
    res.json({
      ok: true,
      service: 'studymate-backend',
      aiConfigured: Boolean(getGeminiClient()),
      primaryModel: PRIMARY_AI_MODEL,
      fallbackModel: FALLBACK_AI_MODEL,
    });
  });

  app.get('/api/webrtc/ice-servers', requireAuth, (_req, res) => {
    const iceServers: Array<{ urls: string | string[]; username?: string; credential?: string }> = [
      {
        urls: [
          'stun:stun.l.google.com:19302',
          'stun:stun1.l.google.com:19302',
          'stun:stun2.l.google.com:19302',
        ],
      },
    ];
    if (process.env.TURN_URL) {
      iceServers.push({
        urls: process.env.TURN_URL,
        username: process.env.TURN_USERNAME || undefined,
        credential: process.env.TURN_CREDENTIAL || undefined,
      });
    }
    res.json({ iceServers });
  });

  // Start a server-tracked focus session for anti-cheat validation
  app.post('/api/sessions/start', requireAuth, (req: AuthedRequest, res: Response) => {
    const uid = req.user!.uid;
    const { subject, durationMinutes, roomId } = req.body as {
      subject?: unknown;
      durationMinutes?: unknown;
      roomId?: unknown;
    };

    const safeSubject = typeof subject === 'string' ? subject.trim().slice(0, 80) : 'General Study';
    const safeMinutes =
      typeof durationMinutes === 'number' && Number.isFinite(durationMinutes)
        ? Math.min(240, Math.max(1, Math.round(durationMinutes)))
        : 25;
    const safeRoomId = typeof roomId === 'string' ? roomId.trim().slice(0, 128) : '';

    const sessionId = `sess_${Date.now()}_${crypto.randomBytes(6).toString('hex')}`;
    const record: ActiveStudySession = {
      sessionId,
      uid,
      roomId: safeRoomId,
      subject: safeSubject || 'General Study',
      durationMinutes: safeMinutes,
      startedAtMs: Date.now(),
      claimed: false,
    };
    activeSessions.set(sessionId, record);

    res.json({
      sessionId,
      durationMinutes: record.durationMinutes,
      startedAtMs: record.startedAtMs,
    });
  });

  // Validate and claim rewards server-side
  app.post('/api/sessions/claim', requireAuth, (req: AuthedRequest, res: Response) => {
    const uid = req.user!.uid;
    const isInternalAccount = req.user!.email.endsWith('@studyroom.local');
    if (!req.user!.emailVerified && !isInternalAccount) {
      res.status(403).json({ error: 'Please verify your email address before claiming study rewards.' });
      return;
    }

    const { sessionId, currentStats, isGroupSession } = req.body as {
      sessionId?: unknown;
      isGroupSession?: unknown;
      currentStats?: {
        totalHours?: number;
        totalPoints?: number;
        completedSessions?: number;
        streakDays?: number;
        longestStreak?: number;
        badges?: string[];
      };
    };

    if (typeof sessionId !== 'string' || !activeSessions.has(sessionId)) {
      res.status(400).json({ error: 'Study session was not started or has expired.' });
      return;
    }

    const session = activeSessions.get(sessionId)!;
    if (session.uid !== uid) {
      res.status(403).json({ error: 'Session does not belong to the authenticated student.' });
      return;
    }
    if (session.claimed) {
      res.status(409).json({ error: 'Rewards for this study session have already been claimed.' });
      return;
    }

    const elapsedMs = Date.now() - session.startedAtMs;
    const requiredMs = Math.max(15_000, session.durationMinutes * 60_000 * 0.8);
    if (elapsedMs < requiredMs) {
      const remainingSec = Math.ceil((requiredMs - elapsedMs) / 1000);
      res.status(400).json({
        error: `Focus session is still in progress. Complete at least ${remainingSec} more seconds to earn verified XP.`,
      });
      return;
    }

    session.claimed = true;

    const prevPoints = Math.max(0, Number(currentStats?.totalPoints || 0));
    const prevHours = Math.max(0, Number(currentStats?.totalHours || 0));
    const prevSessions = Math.max(0, Number(currentStats?.completedSessions || 0));
    const prevStreak = Math.max(0, Number(currentStats?.streakDays || 0));
    const prevLongest = Math.max(0, Number(currentStats?.longestStreak || 0));
    const existingBadges = Array.isArray(currentStats?.badges)
      ? currentStats.badges.filter((b): b is string => typeof b === 'string')
      : [];

    const basePoints = Math.min(140, Math.max(10, Math.round(session.durationMinutes * 2)));
    const groupBonus = isGroupSession ? 25 : 0;
    const streakBonus = prevStreak >= 3 ? 20 : 10;
    const pointsAwarded = Math.min(200, basePoints + groupBonus + streakBonus);

    const newTotalPoints = prevPoints + pointsAwarded;
    const newTotalHours = Number((prevHours + session.durationMinutes / 60).toFixed(2));
    const newCompletedSessions = prevSessions + 1;
    const newStreakDays = Math.max(1, prevStreak + (prevSessions === 0 ? 1 : 0));
    const newLongestStreak = Math.max(prevLongest, newStreakDays);
    const newLevel = computeLevel(newTotalPoints);

    const badgeSet = new Set<string>(existingBadges);
    const unlockedNow: string[] = [];
    const hourNow = new Date().getHours();

    const maybeUnlock = (badge: string, condition: boolean) => {
      if (condition && !badgeSet.has(badge)) {
        badgeSet.add(badge);
        unlockedNow.push(badge);
      }
    };

    maybeUnlock('Early Bird', hourNow >= 5 && hourNow < 9);
    maybeUnlock('Night Owl', hourNow >= 22 || hourNow < 4);
    maybeUnlock('Focus Master', newCompletedSessions >= 5);
    maybeUnlock('7-Day Streak', newStreakDays >= 7);
    maybeUnlock('Study Marathon', session.durationMinutes >= 50 || newTotalHours >= 10);
    maybeUnlock('Team Player', Boolean(isGroupSession));
    maybeUnlock('Exam Champion', /exam|prep|math|physics|bio|chem|cs/i.test(session.subject) && newCompletedSessions >= 3);

    const signature = crypto
      .createHmac('sha256', REWARD_SECRET)
      .update(`${sessionId}:${uid}:${session.durationMinutes}:${pointsAwarded}`)
      .digest('hex')
      .slice(0, 32);

    res.json({
      sessionId,
      subject: session.subject,
      roomId: session.roomId,
      durationMinutes: session.durationMinutes,
      pointsAwarded,
      newTotalPoints,
      newTotalHours,
      newCompletedSessions,
      newStreakDays,
      newLongestStreak,
      newLevel,
      badges: Array.from(badgeSet),
      unlockedNow,
      verificationSignature: signature,
    });
  });

  // Centralized AI Assistant endpoint (with exponential backoff + jitter, timeout, concurrency guard, fallback model)
  app.post('/api/ai/assistant', requireAuth, async (req: AuthedRequest, res: Response) => {
    const uid = req.user!.uid;
    if (!checkRateLimit(`ai:${uid}`, 20, 60_000)) {
      res.status(429).json({
        error: 'Rate limit reached (20 requests/min). Please wait briefly before retrying.',
        code: 'RATE_LIMITED',
        retryable: true,
      });
      return;
    }

    const ai = getGeminiClient();
    if (!ai) {
      res.status(503).json({
        error: 'Gemini API key is not configured on the server. Add GEMINI_API_KEY in Settings > Secrets.',
        code: 'KEY_MISSING',
        retryable: false,
      });
      return;
    }

    const body = req.body as {
      mode?: string;
      prompt?: string;
      history?: Array<{ role: 'user' | 'assistant'; content: string }>;
      language?: string;
      targetLanguage?: string;
      studentLevel?: string;
      studentProfile?: {
        fieldOfStudy?: string;
        university?: string;
        studyGoals?: string;
        level?: string;
        languages?: string[];
      };
      attachment?: { mimeType: string; dataBase64: string; fileName?: string };
    };

    if ((!body.prompt || typeof body.prompt !== 'string' || !body.prompt.trim()) && !body.attachment) {
      res.status(400).json({
        error: 'Please enter a study question or upload a file.',
        code: 'EMPTY_PROMPT',
        retryable: false,
      });
      return;
    }

    const concurrencyErr = acquireAiConcurrencySlot(uid);
    if (concurrencyErr) {
      res.status(concurrencyErr.status).json({
        error: concurrencyErr.message,
        code: concurrencyErr.code,
        retryable: concurrencyErr.retryable,
      });
      return;
    }

    const abortController = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) abortController.abort();
    });

    try {
      const { contents, systemInstruction } = buildAiRequestContents(body);
      const { result, modelUsed, attempts } = await callWithBackoffAndFallback(
        (model) =>
          ai.models.generateContent({
            model,
            contents,
            config: { systemInstruction, abortSignal: abortController.signal },
          }),
        { maxAttempts: 2, timeoutMs: AI_REQUEST_TIMEOUT_MS, signal: abortController.signal, contextLabel: `assistant:${body.mode || 'assistant'}` }
      );

      const reply = (result.text || '').trim();
      if (!reply) {
        res.status(502).json({
          error: 'The AI returned an empty response. Please rephrase or try again.',
          code: 'EMPTY_RESPONSE',
          retryable: true,
        });
        return;
      }

      res.json({ reply, modelUsed, attempts });
    } catch (err) {
      const normalized =
        err && typeof err === 'object' && 'status' in err && 'code' in err
          ? (err as NormalizedAiError)
          : classifyAiError(err);
      if (normalized.status === 499) return;
      res.status(normalized.status).json({
        error: normalized.message,
        code: normalized.code,
        retryable: normalized.retryable,
      });
    } finally {
      releaseAiConcurrencySlot(uid);
    }
  });

  // Streaming SSE AI Assistant endpoint (progressive token delivery + keepalive + cooldown-aware fallback + abort cancellation)
  app.post('/api/ai/assistant/stream', requireAuth, async (req: AuthedRequest, res: Response) => {
    const uid = req.user!.uid;
    if (!checkRateLimit(`ai:${uid}`, 20, 60_000)) {
      res.status(429).json({
        error: 'Rate limit reached (20 requests/min). Please wait briefly before retrying.',
        code: 'RATE_LIMITED',
        retryable: true,
      });
      return;
    }

    const ai = getGeminiClient();
    if (!ai) {
      res.status(503).json({
        error: 'Gemini API key is not configured on the server. Add GEMINI_API_KEY in Settings > Secrets.',
        code: 'KEY_MISSING',
        retryable: false,
      });
      return;
    }

    const body = req.body as {
      mode?: string;
      prompt?: string;
      history?: Array<{ role: 'user' | 'assistant'; content: string }>;
      language?: string;
      targetLanguage?: string;
      studentLevel?: string;
      studentProfile?: {
        fieldOfStudy?: string;
        university?: string;
        studyGoals?: string;
        level?: string;
        languages?: string[];
      };
      attachment?: { mimeType: string; dataBase64: string; fileName?: string };
    };

    if ((!body.prompt || typeof body.prompt !== 'string' || !body.prompt.trim()) && !body.attachment) {
      res.status(400).json({
        error: 'Please enter a study question or upload a file.',
        code: 'EMPTY_PROMPT',
        retryable: false,
      });
      return;
    }

    let requestData: ReturnType<typeof buildAiRequestContents>;
    try {
      requestData = buildAiRequestContents(body);
    } catch (err) {
      const normalized = err as NormalizedAiError;
      res.status(normalized.status || 400).json({
        error: normalized.message || 'Invalid request.',
        code: normalized.code || 'BAD_REQUEST',
        retryable: false,
      });
      return;
    }

    const concurrencyErr = acquireAiConcurrencySlot(uid);
    if (concurrencyErr) {
      res.status(concurrencyErr.status).json({
        error: concurrencyErr.message,
        code: concurrencyErr.code,
        retryable: concurrencyErr.retryable,
      });
      return;
    }

    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();

    const abortController = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) abortController.abort();
    });

    const totalTimer = setTimeout(() => {
      abortController.abort();
    }, AI_STREAM_TOTAL_TIMEOUT_MS);

    const heartbeatTimer = setInterval(() => {
      if (!res.writableEnded && !abortController.signal.aborted) {
        res.write(': keepalive\n\n');
      }
    }, 12_000);

    const writeEvent = (event: string, data: unknown) => {
      if (res.writableEnded || abortController.signal.aborted) return;
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };

    try {
      const models = getOrderedCandidateModels();
      let streamedText = '';
      let succeeded = false;
      let lastErr: NormalizedAiError | null = null;
      let quotaExhaustedErr: NormalizedAiError | null = null;
      let totalStreamAttempts = 0;

      for (const model of models) {
        const inTemporaryCooldown = (modelCooldownInfo.get(model)?.until || 0) > Date.now();
        const maxAttemptsForModel = inTemporaryCooldown ? 1 : 2;
        for (let attempt = 1; attempt <= maxAttemptsForModel; attempt++) {
          if (abortController.signal.aborted) break;
          totalStreamAttempts++;
          if (attempt > 1 || model !== models[0]) {
            writeEvent('status', { state: 'retrying', attempt, maxAttempts: maxAttemptsForModel, model });
          } else {
            writeEvent('status', { state: 'streaming', attempt, model });
          }

          try {
            const stream = await withTimeout(
              ai.models.generateContentStream({
                model,
                contents: requestData.contents,
                config: {
                  systemInstruction: requestData.systemInstruction,
                  abortSignal: abortController.signal,
                },
              }),
              AI_REQUEST_TIMEOUT_MS,
              abortController.signal
            );

            const iterator = stream[Symbol.asyncIterator]();
            while (true) {
              if (abortController.signal.aborted) break;
              const nextChunk = await withTimeout(iterator.next(), AI_REQUEST_TIMEOUT_MS, abortController.signal);
              if (nextChunk.done) break;
              const chunkText = nextChunk.value?.text || '';
              if (chunkText) {
                streamedText += chunkText;
                writeEvent('chunk', { text: chunkText });
              }
            }

            if (streamedText.trim().length > 0) {
              modelCooldownInfo.delete(model);
              writeEvent('done', { reply: streamedText, modelUsed: model, attempts: totalStreamAttempts });
              succeeded = true;
              break;
            }
            throw new Error('Empty stream response');
          } catch (err) {
            if (abortController.signal.aborted) break;
            const classified = classifyAiError(err);
            lastErr = classified;
            if (classified.code === 'QUOTA_EXHAUSTED') {
              quotaExhaustedErr = classified;
            }
            if (classified.cooldownMs) {
              modelCooldownInfo.set(model, { until: Date.now() + classified.cooldownMs, code: classified.code });
            }

            // If partial text already arrived or error is fatal/daily-quota, stop retrying this model
            if (streamedText.length > 0) {
              break;
            }
            if (classified.status === 400 || classified.status === 401 || classified.status === 403 || classified.status === 404) {
              lastErr = classified;
              succeeded = false;
              writeEvent('error', classified);
              abortController.abort();
              break;
            }
            if (classified.retrySameModel === false) {
              break;
            }
            if (attempt < maxAttemptsForModel) {
              const delay = 750 * Math.pow(2, attempt - 1) + Math.floor(Math.random() * 450);
              await sleep(delay, abortController.signal);
            }
          }
        }
        if (succeeded || abortController.signal.aborted || streamedText.length > 0) break;
      }

      if (!succeeded && !abortController.signal.aborted) {
        const finalError =
          lastErr?.status === 503 && quotaExhaustedErr
            ? quotaExhaustedErr
            : lastErr || {
                status: 503,
                code: 'UNAVAILABLE',
                message: 'The AI model is temporarily unavailable. Please retry.',
                retryable: true,
              };
        console.info(`[STUDYMATE AI STREAM] ${body.mode || 'assistant'} unavailable after ${totalStreamAttempts} attempt(s): ${finalError.status} ${finalError.code}`);
        writeEvent('error', finalError);
      }
    } catch (err) {
      if (!abortController.signal.aborted) {
        const classified = classifyAiError(err);
        writeEvent('error', classified);
      }
    } finally {
      clearTimeout(totalTimer);
      clearInterval(heartbeatTimer);
      releaseAiConcurrencySlot(uid);
      if (!res.writableEnded) res.end();
    }
  });

  // Smart Study Session Generator (structured JSON + backoff + cooldown-aware fallback + safe JSON parse)
  app.post('/api/ai/smart-session', requireAuth, async (req: AuthedRequest, res: Response) => {
    const uid = req.user!.uid;
    if (!checkRateLimit(`ai_session:${uid}`, 15, 60_000)) {
      res.status(429).json({
        error: 'Rate limit reached. Please wait a minute before generating another plan.',
        code: 'RATE_LIMITED',
        retryable: true,
      });
      return;
    }

    const ai = getGeminiClient();
    if (!ai) {
      res.status(503).json({
        error: 'Gemini API key is not configured on the server. Add GEMINI_API_KEY in Settings > Secrets.',
        code: 'KEY_MISSING',
        retryable: false,
      });
      return;
    }

    const { subject, topic, durationMinutes, participantsCount, difficulty, language } = req.body as {
      subject?: string;
      topic?: string;
      durationMinutes?: number;
      participantsCount?: number;
      difficulty?: string;
      language?: string;
    };

    if (!subject || !String(subject).trim() || !topic || !String(topic).trim()) {
      res.status(400).json({ error: 'Subject and topic are required.', code: 'BAD_REQUEST', retryable: false });
      return;
    }

    const concurrencyErr = acquireAiConcurrencySlot(uid);
    if (concurrencyErr) {
      res.status(concurrencyErr.status).json({
        error: concurrencyErr.message,
        code: concurrencyErr.code,
        retryable: concurrencyErr.retryable,
      });
      return;
    }

    const langLabel = language === 'ar' ? 'Arabic' : language === 'fr' ? 'French' : 'English';
    const abortController = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) abortController.abort();
    });

    try {
      const { result, modelUsed } = await callWithBackoffAndFallback(
        (model) =>
          ai.models.generateContent({
            model,
            contents: `Design a structured collaborative study session in ${langLabel}.
Subject: ${String(subject).trim().slice(0, 80)}
Topic: ${String(topic).trim().slice(0, 140)}
Duration: ${Math.min(240, Math.max(15, Number(durationMinutes || 50)))} minutes
Participants: ${Math.min(50, Math.max(1, Number(participantsCount || 4)))}
Difficulty: ${String(difficulty || 'Intermediate').slice(0, 30)}`,
            config: {
              abortSignal: abortController.signal,
              systemInstruction:
                'You are an academic learning designer. Create practical, motivating study session blueprints with realistic Pomodoro break pacing and active recall questions.',
              responseMimeType: 'application/json',
              responseSchema: {
                type: Type.OBJECT,
                properties: {
                  title: { type: Type.STRING },
                  objectives: { type: Type.ARRAY, items: { type: Type.STRING } },
                  agenda: {
                    type: Type.ARRAY,
                    items: {
                      type: Type.OBJECT,
                      properties: {
                        minuteRange: { type: Type.STRING },
                        phase: { type: Type.STRING },
                        details: { type: Type.STRING },
                      },
                    },
                  },
                  activities: { type: Type.ARRAY, items: { type: Type.STRING } },
                  breakSchedule: { type: Type.STRING },
                  revisionQuestions: { type: Type.ARRAY, items: { type: Type.STRING } },
                },
              },
            },
          }),
        { maxAttempts: 2, timeoutMs: 50_000, signal: abortController.signal, contextLabel: 'smart-session' }
      );

      const cleanText = stripJsonCodeFences(result.text || '{}');
      const parsed = JSON.parse(cleanText) as Record<string, unknown>;
      if (!parsed || typeof parsed.title !== 'string') {
        throw new Error('Malformed JSON plan from AI model.');
      }

      res.json({ plan: parsed, modelUsed });
    } catch (err) {
      const normalized =
        err && typeof err === 'object' && 'status' in err && 'code' in err
          ? (err as NormalizedAiError)
          : classifyAiError(err);
      if (normalized.status === 499) return;
      res.status(normalized.status).json({
        error: normalized.message,
        code: normalized.code,
        retryable: normalized.retryable,
      });
    } finally {
      releaseAiConcurrencySlot(uid);
    }
  });

  const server = http.createServer(app);

  // Real-time WebSocket server for room sync, Pomodoro timers, presence, floating reactions, typing, and WebRTC signaling
  const wss = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req, socket, head) => {
    const pathname = (req.url || '/').split('?')[0];
    if (pathname === '/ws') {
      wss.handleUpgrade(req, socket, head, (ws) => {
        wss.emit('connection', ws, req);
      });
    }
  });

  wss.on('connection', (ws) => {
    let client: ConnectedClient | null = null;

    ws.on('message', async (raw) => {
      try {
        const msg = JSON.parse(raw.toString()) as { type: string; [key: string]: unknown };

        if (msg.type === 'auth') {
          const token = typeof msg.token === 'string' ? msg.token : '';
          const user = await verifyFirebaseIdToken(token);
          if (!user) {
            ws.send(JSON.stringify({ type: 'auth:error', error: 'Invalid auth token' }));
            ws.close();
            return;
          }
          client = {
            ws,
            uid: user.uid,
            username: typeof msg.username === 'string' ? msg.username.slice(0, 40) : user.displayName,
            avatarUrl: typeof msg.avatarUrl === 'string' ? msg.avatarUrl.slice(0, 500) : '',
            roomId: null,
          };
          if (!userSockets.has(user.uid)) userSockets.set(user.uid, new Set());
          userSockets.get(user.uid)!.add(client);

          const onlineUids = Array.from(userSockets.keys());
          ws.send(JSON.stringify({ type: 'auth:ok', uid: user.uid, onlineUids }));
          broadcastAll({ type: 'presence:update', uid: user.uid, online: true });
          return;
        }

        if (!client) {
          ws.send(JSON.stringify({ type: 'error', error: 'Authenticate first' }));
          return;
        }

        if (msg.type === 'room:join') {
          const roomId = typeof msg.roomId === 'string' ? msg.roomId : '';
          if (!roomId) return;

          if (client.roomId && client.roomId !== roomId) {
            roomPeers.get(client.roomId)?.delete(client);
            broadcastToRoom(client.roomId, { type: 'room:peer-left', uid: client.uid });
          }

          client.roomId = roomId;
          if (!roomPeers.has(roomId)) roomPeers.set(roomId, new Set());
          roomPeers.get(roomId)!.add(client);

          if (!roomTimers.has(roomId)) {
            roomTimers.set(roomId, {
              mode: 'focus',
              durationSec: 25 * 60,
              remainingSec: 25 * 60,
              running: false,
              startedAtMs: 0,
            });
          }

          const timer = roomTimers.get(roomId)!;
          const peersList = Array.from(roomPeers.get(roomId) || []).map((p) => ({
            uid: p.uid,
            username: p.username,
            avatarUrl: p.avatarUrl,
          }));

          ws.send(
            JSON.stringify({
              type: 'room:state',
              roomId,
              timer: {
                ...timer,
                remainingSec: computeRemainingSec(timer),
              },
              peers: peersList,
            })
          );

          broadcastToRoom(
            roomId,
            {
              type: 'room:peer-joined',
              uid: client.uid,
              username: client.username,
              avatarUrl: client.avatarUrl,
            },
            client
          );
          return;
        }

        if (msg.type === 'room:leave') {
          const roomId = client.roomId;
          if (roomId) {
            roomPeers.get(roomId)?.delete(client);
            broadcastToRoom(roomId, { type: 'room:peer-left', uid: client.uid });
            client.roomId = null;
          }
          return;
        }

        if (msg.type === 'room:reaction' && client.roomId) {
          const emoji = typeof msg.emoji === 'string' ? msg.emoji.slice(0, 8) : '✨';
          broadcastToRoom(client.roomId, {
            type: 'room:reaction',
            roomId: client.roomId,
            uid: client.uid,
            username: client.username,
            emoji,
            id: `${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
          });
          return;
        }

        if (msg.type === 'timer:control' && client.roomId) {
          const roomId = client.roomId;
          const action = msg.action as string;
          const current = roomTimers.get(roomId) || {
            mode: 'focus' as const,
            durationSec: 1500,
            remainingSec: 1500,
            running: false,
            startedAtMs: 0,
          };

          if (action === 'start') {
            current.remainingSec = computeRemainingSec(current);
            if (current.remainingSec <= 0) current.remainingSec = current.durationSec;
            current.running = true;
            current.startedAtMs = Date.now();
          } else if (action === 'pause') {
            current.remainingSec = computeRemainingSec(current);
            current.running = false;
            current.startedAtMs = 0;
          } else if (action === 'reset') {
            current.running = false;
            current.remainingSec = current.durationSec;
            current.startedAtMs = 0;
          } else if (action === 'mode') {
            const mode = msg.mode as RoomTimerState['mode'];
            const durationSec = Math.min(7200, Math.max(60, Number(msg.durationSec || 1500)));
            current.mode = mode || 'focus';
            current.durationSec = durationSec;
            current.remainingSec = durationSec;
            current.running = false;
            current.startedAtMs = 0;
          }

          roomTimers.set(roomId, current);
          broadcastToRoom(roomId, {
            type: 'timer:sync',
            roomId,
            timer: {
              ...current,
              remainingSec: computeRemainingSec(current),
            },
            updatedBy: client.username,
          });
          return;
        }

        if (msg.type === 'chat:typing') {
          if (msg.scope === 'room' && client.roomId) {
            broadcastToRoom(
              client.roomId,
              {
                type: 'chat:typing',
                scope: 'room',
                roomId: client.roomId,
                uid: client.uid,
                username: client.username,
                isTyping: Boolean(msg.isTyping),
              },
              client
            );
          } else if (msg.scope === 'dm' && typeof msg.targetUid === 'string') {
            sendToUser(msg.targetUid, {
              type: 'chat:typing',
              scope: 'dm',
              conversationId: msg.conversationId,
              uid: client.uid,
              username: client.username,
              isTyping: Boolean(msg.isTyping),
            });
          }
          return;
        }

        if (msg.type === 'rtc:speaking' && client.roomId) {
          broadcastToRoom(
            client.roomId,
            {
              type: 'rtc:speaking',
              uid: client.uid,
              isSpeaking: Boolean(msg.isSpeaking),
            },
            client
          );
          return;
        }

        // Relay WebRTC signaling messages (offer, answer, ice-candidate, call invites)
        if (
          msg.type === 'rtc:offer' ||
          msg.type === 'rtc:answer' ||
          msg.type === 'rtc:ice-candidate' ||
          msg.type === 'call:invite' ||
          msg.type === 'call:accept' ||
          msg.type === 'call:decline' ||
          msg.type === 'call:end'
        ) {
          const targetUid = typeof msg.targetUid === 'string' ? msg.targetUid : '';
          if (targetUid) {
            sendToUser(targetUid, {
              ...msg,
              fromUid: client.uid,
              fromName: client.username,
              fromAvatar: client.avatarUrl,
            });
          }
          return;
        }

        if (msg.type === 'notify:push' && typeof msg.targetUid === 'string') {
          sendToUser(msg.targetUid, {
            type: 'notify:new',
            title: msg.title,
            body: msg.body,
            notificationType: msg.notificationType,
          });
        }
      } catch {
        // Ignore malformed WS payloads
      }
    });

    ws.on('close', () => {
      if (!client) return;
      if (client.roomId) {
        roomPeers.get(client.roomId)?.delete(client);
        broadcastToRoom(client.roomId, { type: 'room:peer-left', uid: client.uid });
      }
      userSockets.get(client.uid)?.delete(client);
      if (userSockets.get(client.uid)?.size === 0) {
        userSockets.delete(client.uid);
        broadcastAll({ type: 'presence:update', uid: client.uid, online: false });
      }
    });
  });

  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const disableHmr = process.env.DISABLE_HMR === 'true';
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        allowedHosts: true,
        ws: { server },
        hmr: disableHmr ? false : { server },
      },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  server.listen(PORT, '0.0.0.0', () => {
    console.log(`STUDYMATE server listening on http://0.0.0.0:${PORT}`);
  });
}

startServer();
