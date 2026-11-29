import { config } from "../config.js";
import {
  chatCompletion,
  chatCompletionJson,
} from "../services/openrouter.service.js";
import {
  createSession,
  getSession,
  beginProcessing,
  endProcessing,
  recordQuestion,
  recordAnswer,
  rollbackAnswer,
  markCompleted,
  saveFeedback,
  publicSession,
} from "../services/session.service.js";
import {
  evaluatorSystemPrompt,
  transcriptForEvaluator,
} from "../prompts/index.js";
import { estimateAnswerSeconds } from "../timeLimit.js";
import { assertOwner } from "../middleware/auth.js";
import { denyFeature, takeQuota } from "../middleware/plan.js";
import { normalizeRubric } from "../rubric.js";
import { checkInterviewSetup } from "../plans.js";
import { looksLikeNonsense } from "../textQuality.js";

/** Shown when the pre-check or the interviewer decides a reply isn't an answer. */
export const NOT_AN_ANSWER_ERROR =
  "That doesn't look like an answer to the question. Give it a real try, or press Skip to move on.";
export const NOT_A_JD_ERROR =
  "That doesn't look like a job description. Paste the posting for the role you're practicing for.";

/** The interviewer's codes for "this isn't real input" (see interviewerSystemPrompt). */
const hasCode = (text, name) =>
  typeof text === "string" && text.toUpperCase().includes(`[[${name}]]`);

/**
 * POST /api/interview/start
 * body: { jobDescription, questionCount?, focus?, resumeText?, mode? }
 */
export async function startInterview(req, res, next) {
  try {
    const { jobDescription, questionCount, focus, resumeText, mode } =
      req.body ?? {};

    if (typeof jobDescription !== "string") {
      return res.status(400).json({ error: "Paste a job description to start the interview." });
    }
    const jd = jobDescription.trim();
    if (jd.length < config.minJobDescriptionLength) {
      return res.status(400).json({
        error: `That job description is too short. Paste at least ${config.minJobDescriptionLength} characters so the questions can be tailored to it.`,
      });
    }
    if (jd.length > config.maxJobDescriptionLength) {
      return res.status(400).json({
        error: `That job description is too long. Trim it to ${config.maxJobDescriptionLength.toLocaleString("en-US")} characters or fewer.`,
      });
    }

    if (looksLikeNonsense(jd, { fillers: true })) {
      return res.status(400).json({ error: NOT_A_JD_ERROR });
    }

    if (focus != null && !config.interviewFocuses.includes(focus)) {
      return res.status(400).json({ error: "Pick an interview focus from the list." });
    }
    if (mode != null && !config.interviewModes.includes(mode)) {
      return res.status(400).json({ error: "Choose whether you'll type or speak your answers." });
    }
    let resume = "";
    if (resumeText != null) {
      if (typeof resumeText !== "string") {
        return res.status(400).json({ error: "Your resume couldn't be read. Paste it as plain text." });
      }
      resume = resumeText.trim().slice(0, config.maxInterviewResumeLength);
    }

    // The plan decides the options (speak mode, focus, question count) and
    // how many interviews a day. "Practice again" comes through here too, so
    // a repeat of a Pro-only interview on Regular is refused the same way.
    if (req.plan) {
      const denied = checkInterviewSetup(req.plan, { questionCount, focus, mode });
      if (denied) return denyFeature(res, denied);
    }
    const hold = await takeQuota(req, res, "interviews");
    if (!hold) return;

    let session;
    let question;
    try {
      session = createSession(jd, req.clientId, {
        totalQuestions: questionCount,
        focus,
        resumeText: resume,
        mode,
      });
      question = await chatCompletion(session.messages);
    } catch (err) {
      // No first question, no interview — don't count it against today's.
      hold.refund();
      throw err;
    }
    // The model judged the "job description" to be nonsense or something else
    // entirely. No interview happened, so it costs none of today's.
    if (hasCode(question, "NOT_A_JOB_DESCRIPTION") || hasCode(question, "NOT_AN_ANSWER")) {
      hold.refund();
      return res.status(400).json({ error: NOT_A_JD_ERROR });
    }
    const timeLimitSeconds = estimateAnswerSeconds(question);
    recordQuestion(session, question, timeLimitSeconds);

    return res.status(201).json({
      sessionId: session.id,
      question,
      questionNumber: session.askedCount,
      totalQuestions: session.totalQuestions,
      // Echoed back so the client drives the chat screen off what the server
      // actually accepted, not off what it asked for.
      mode: session.mode,
      timeLimitSeconds,
      done: false,
    });
  } catch (err) {
    next(err);
  }
}

/**
 * What the client gets back after the interview has moved on to question
 * `session.askedCount` — the normal response, and also the replay response.
 */
function progressResponse(session) {
  if (session.status === "completed") {
    return {
      question: null,
      questionNumber: session.askedCount,
      totalQuestions: session.totalQuestions,
      done: true,
    };
  }
  const current = session.qaPairs[session.qaPairs.length - 1];
  return {
    question: current.question,
    questionNumber: session.askedCount,
    totalQuestions: session.totalQuestions,
    timeLimitSeconds: current.timeLimitSeconds,
    done: false,
  };
}

/**
 * Was this answer already taken? A client that gave up waiting (its own
 * timeout, a dropped connection) re-sends the same answer, but the server may
 * well have finished the first time. `questionNumber` says which question the
 * client is answering, so a re-send is recognised and answered with where the
 * interview is now, instead of being recorded against the NEXT question.
 */
function isReplay(session, questionNumber) {
  if (questionNumber === session.askedCount - 1 && session.status !== "completed") {
    return true;
  }
  const last = session.qaPairs[session.qaPairs.length - 1];
  return (
    questionNumber === session.askedCount &&
    session.status === "completed" &&
    session.askedCount >= session.totalQuestions &&
    last?.answer != null
  );
}

/**
 * POST /api/interview/:sessionId/answer
 * body: { answer, questionNumber?, timedOut?, delivery? }
 *
 * `questionNumber` is optional for older clients; when present it makes a
 * re-sent answer idempotent (see isReplay).
 */
export async function submitAnswer(req, res, next) {
  try {
    const session = getSession(req.params.sessionId);
    if (!session) return res.status(404).json({ error: "This interview has expired. Start a new one to keep practicing." });
    assertOwner(session, req);

    const { answer, questionNumber, timedOut, delivery } = req.body ?? {};
    const qn = questionNumber == null ? null : Number(questionNumber);
    if (qn != null && (!Number.isInteger(qn) || qn < 1)) {
      return res.status(400).json({ error: "The interview got out of sync. Refresh the page to continue." });
    }

    if (qn != null && isReplay(session, qn)) {
      if (session.processing) {
        return res
          .status(409)
          .json({ error: "Still processing your previous answer. Please wait." });
      }
      return res.status(200).json(progressResponse(session));
    }

    if (session.status === "completed") {
      return res.status(409).json({ error: "This interview has already ended." });
    }
    if (qn != null && qn !== session.askedCount) {
      return res.status(409).json({
        error: "This answer is out of step with the interview. Refresh the page to continue.",
      });
    }

    if (typeof answer !== "string") {
      return res.status(400).json({ error: "Write or say an answer before sending, or skip the question." });
    }
    // A normal submit needs content; a timed-out submit may be empty (the
    // question is then treated as skipped, like ending the interview early).
    if (answer.trim().length === 0 && !timedOut) {
      return res.status(400).json({ error: "Write or say an answer before sending, or skip the question." });
    }
    if (answer.length > config.maxAnswerLength) {
      return res.status(400).json({
        error: `That answer is too long. Keep it under ${config.maxAnswerLength.toLocaleString("en-US")} characters.`,
      });
    }

    // Keyboard mashing, "idk", "test test test": refused before any model
    // call. A timed-out submit can't be refused (the clock has run out), so
    // nonsense there is recorded as no answer, the same as a skip.
    let answerText = answer.trim();
    if (looksLikeNonsense(answerText, { fillers: true })) {
      if (!timedOut) return res.status(400).json({ error: NOT_AN_ANSWER_ERROR });
      answerText = "";
    }

    if (!beginProcessing(session)) {
      return res
        .status(409)
        .json({ error: "Still processing your previous answer. Please wait." });
    }

    // Only the path that took the lock releases it — see the finally below.
    try {
      const measured = normalizeDelivery(delivery, session);
      recordAnswer(session, answerText, measured);

      // Was that the final answer?
      if (session.askedCount >= session.totalQuestions) {
        markCompleted(session);
        return res.status(200).json(progressResponse(session));
      }

      let question;
      try {
        question = await chatCompletion(session.messages);
      } catch (err) {
        // Put the session back exactly as it was, so the client's retry is a
        // clean first attempt rather than a duplicate user turn.
        rollbackAnswer(session);
        throw err;
      }

      // The interviewer judged the reply not to be an attempt at an answer
      // (off-topic, a joke, nonsense the pre-check missed). Undo it so the
      // same question stands. A timed-out submit has to move on regardless,
      // so there the code means "record it as no answer" and ask again.
      if (hasCode(question, "NOT_AN_ANSWER")) {
        rollbackAnswer(session);
        if (!timedOut) return res.status(400).json({ error: NOT_AN_ANSWER_ERROR });
        recordAnswer(session, "", measured);
        try {
          question = await chatCompletion(session.messages);
        } catch (err) {
          rollbackAnswer(session);
          throw err;
        }
        if (hasCode(question, "NOT_AN_ANSWER")) {
          rollbackAnswer(session);
          const err = new Error("The interviewer couldn't continue. Please try again.");
          err.status = 502;
          err.expose = true;
          throw err;
        }
      }

      recordQuestion(session, question, estimateAnswerSeconds(question));

      return res.status(200).json(progressResponse(session));
    } finally {
      endProcessing(session);
    }
  } catch (err) {
    next(err);
  }
}

/**
 * POST /api/interview/:sessionId/feedback
 * Generates (once) and returns final scoring. Works after the last answer or
 * when the user ends the interview early.
 */
export async function generateFeedback(req, res, next) {
  let session;
  try {
    session = getSession(req.params.sessionId);
    if (!session) return res.status(404).json({ error: "This interview has expired. Start a new one to keep practicing." });
    assertOwner(session, req);

    if (session.feedback) {
      return res.status(200).json(session.feedback);
    }

    // Evaluate every question that was actually asked — skipped ones included,
    // so the report reflects the whole interview instead of silently dropping
    // unanswered questions.
    const askedPairs = session.qaPairs.filter((p) => p.question);
    const answeredCount = askedPairs.filter((p) => p.answer && p.answer.trim()).length;
    if (answeredCount === 0) {
      return res.status(400).json({ error: "Answer at least one question to get feedback." });
    }

    if (!beginProcessing(session)) {
      return res
        .status(409)
        .json({ error: "Feedback is already being generated. Please wait." });
    }

    try {
      // Re-check now that we hold the lock (a concurrent request may have won).
      if (session.feedback) return res.status(200).json(session.feedback);

      // End the interview if the user bailed early.
      if (session.status !== "completed") markCompleted(session);

      const messages = [
        {
          role: "system",
          content: evaluatorSystemPrompt(session.jobDescription, {
            mode: session.mode,
          }),
        },
        {
          role: "user",
          content:
            "Here is the interview transcript. Evaluate it and return the JSON.\n\n" +
            transcriptForEvaluator(askedPairs),
        },
      ];

      // `kind` is the interview pool's default anyway; passing it explicitly is
      // what words the "unparseable response" error as being about feedback.
      // Ultimate's feedback comes from the stronger evaluator model when one
      // is configured (ULTIMATE_EVALUATOR_MODEL); everyone else, the default.
      const evaluatorModel =
        req.plan?.strongerEvaluator && config.billing.ultimateEvaluatorModel
          ? config.billing.ultimateEvaluatorModel
          : undefined;
      const feedback = await chatCompletionJson(messages, {
        kind: "interview",
        model: evaluatorModel,
      });
      const normalized = normalizeFeedback(feedback, askedPairs);

      saveFeedback(session, normalized);
      return res.status(200).json(normalized);
    } finally {
      endProcessing(session);
    }
  } catch (err) {
    next(err);
  }
}

/**
 * GET /api/interview/:sessionId  (debug / page refresh)
 */
export function getSessionState(req, res) {
  const session = getSession(req.params.sessionId, { touch: false });
  if (!session) return res.status(404).json({ error: "This interview has expired. Start a new one to keep practicing." });
  assertOwner(session, req);
  return res.status(200).json(publicSession(session));
}

// --- helpers -------------------------------------------------------------

/** Round and clamp to a range, or null if it isn't a usable number. */
function clampOrNull(n, min, max) {
  if (n == null) return null;
  const v = Math.round(Number(n));
  if (!Number.isFinite(v)) return null;
  return Math.min(max, Math.max(min, v));
}

/**
 * Speak-mode delivery metrics, rebuilt from scratch out of a numeric allowlist.
 *
 * Everything here is measured in the candidate's browser, so none of it is
 * trusted: unknown keys are dropped, each value is coerced to an integer and
 * clamped, and a metric the browser couldn't estimate stays null rather than
 * becoming a zero the evaluator would read as "they never paused". Returns null
 * for a type-mode session, so no amount of client-side insistence can attach
 * delivery data to an interview that wasn't spoken.
 *
 * @param {unknown} raw
 * @param {{ mode?: string }} session
 * @returns {{ wpm: number|null, pauseCount: number|null, pauseMs: number|null,
 *   speakingMs: number|null, onCameraPct: number|null } | null}
 */
export function normalizeDelivery(raw, session) {
  if (session?.mode !== "speak") return null;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;

  const d = config.delivery;
  const wpm = clampOrNull(raw.wpm, d.minWpm, d.maxWpm);
  const pauseCount = clampOrNull(raw.pauseCount, 0, d.maxPauseCount);
  const pauseMs = clampOrNull(raw.pauseMs, 0, d.maxPauseMs);
  const speakingMs = clampOrNull(raw.speakingMs, 0, d.maxSpeakingMs);
  const onCameraPct = clampOrNull(raw.onCameraPct, 0, 100);

  // Nothing measurable came through — store null rather than an object of nulls.
  if (
    wpm == null &&
    pauseCount == null &&
    pauseMs == null &&
    speakingMs == null &&
    onCameraPct == null
  ) {
    return null;
  }

  // A pause total without a count is meaningless on its own, and vice versa.
  const hasPauses = pauseCount != null;
  return {
    wpm,
    pauseCount,
    pauseMs: hasPauses ? pauseMs ?? 0 : null,
    speakingMs,
    onCameraPct,
  };
}

function toText(v) {
  if (typeof v === "string") return v;
  if (v == null) return "";
  if (typeof v === "object") {
    return String(v.text ?? v.point ?? v.value ?? JSON.stringify(v));
  }
  return String(v);
}

export function normalizeFeedback(raw, qaPairs) {
  const clampInt = (n, min, max, fallback) => {
    const v = Math.round(Number(n));
    return Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : fallback;
  };

  const perQuestion = Array.isArray(raw?.perQuestion) ? raw.perQuestion : [];
  const usedIdx = new Set();

  return {
    overallScore: clampInt(raw?.overallScore, 0, 100, 0),
    summary: typeof raw?.summary === "string" ? raw.summary : "",
    // Answer quality on four fixed dimensions (0–10 each), which Progress
    // charts per role. Null when the model didn't give one.
    rubric: normalizeRubric(raw?.rubric),
    strengths: Array.isArray(raw?.strengths)
      ? raw.strengths.map(toText).filter(Boolean)
      : [],
    weaknesses: Array.isArray(raw?.weaknesses)
      ? raw.weaknesses.map(toText).filter(Boolean)
      : [],
    perQuestion: qaPairs.map((p, i) => {
      // Prefer an explicit questionNumber match; fall back to positional only if
      // that slot hasn't already been claimed by another question.
      let matchIdx = perQuestion.findIndex(
        (q) => Number(q?.questionNumber) === p.questionNumber
      );
      if (matchIdx === -1 && !usedIdx.has(i) && perQuestion[i]) matchIdx = i;
      const match = matchIdx >= 0 ? perQuestion[matchIdx] : {};
      if (matchIdx >= 0) usedIdx.add(matchIdx);

      const skipped = !(p.answer && p.answer.trim());
      return {
        questionNumber: p.questionNumber,
        question: p.question,
        answer: p.answer || "",
        timeLimitSeconds: p.timeLimitSeconds ?? null,
        score: skipped ? 0 : clampInt(match?.score, 0, 10, 0),
        comment:
          typeof match?.comment === "string"
            ? match.comment
            : toText(match?.comment) ||
              (skipped ? "No answer was given for this question." : ""),
      };
    }),
  };
}
