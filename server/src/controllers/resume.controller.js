import { config } from "../config.js";
import { chatCompletionJson } from "../services/openrouter.service.js";
import {
  resumeBuilderSystemPrompt,
  resumeImportSystemPrompt,
  resumeTurnMessage,
} from "../prompts/index.js";
import {
  normalizeResume,
  validateChatHistory,
  interpretModelTurn,
  mergeModelResume,
  isResumeEmpty,
} from "../services/resume.service.js";
import { takeQuota } from "../middleware/plan.js";
import { looksLikeNonsense } from "../textQuality.js";

export const NONSENSE_MESSAGE_ERROR =
  "That message doesn't look like something I can work with. Tell me about your experience, or ask for a change to your resume.";
const NOT_A_RESUME_ERROR =
  "That doesn't look like a resume. Paste the text of your resume, or upload it as a PDF.";

/**
 * Resume Builder chat — one stateless turn.
 *
 *   POST /api/resume/chat  { messages: [{ role, content }], resume }
 *     -> { reply, resume, changed }
 *
 * Stateless by design (like Job Matches): the client owns the conversation and
 * the live document, and re-sends both. That is what keeps the model and the
 * user's manual edits in sync — the resume posted here is the state the user is
 * actually looking at, so the model can never answer from a stale copy it
 * remembered from earlier in the conversation.
 *
 * Runs in the separate "resume" model-budget pool.
 */
export async function chatResume(req, res, next) {
  try {
    const { messages, resume } = req.body ?? {};

    const history = validateChatHistory(messages);
    if (history.error) {
      return res.status(400).json({ error: history.error });
    }

    // Guard the raw payload before normalizing: a huge blob costs tokens even if
    // normalization would trim it back down.
    if (resume != null) {
      let serialized;
      try {
        serialized = JSON.stringify(resume);
      } catch {
        return res.status(400).json({ error: "That resume could not be read." });
      }
      if (serialized.length > config.resume.maxResumeJsonLength) {
        return res.status(400).json({
          error: "That resume is too long. Trim a section and try again.",
        });
      }
    }

    const current = normalizeResume(resume);

    // Keyboard mashing and the like get an answer without a model call or
    // one of today's messages.
    const newest = history.messages[history.messages.length - 1].content;
    if (looksLikeNonsense(newest)) {
      return res.status(400).json({ error: NONSENSE_MESSAGE_ERROR });
    }

    // Prior turns go through verbatim; the newest user message is folded into
    // one final message alongside the live document.
    const prior = history.messages.slice(0, -1);
    const latest = history.messages[history.messages.length - 1].content;

    // One AI message from the plan's daily allowance, refunded if the model
    // call fails (a failed turn changes nothing, so it shouldn't cost one).
    const hold = await takeQuota(req, res, "resumeMessages");
    if (!hold) return;

    let raw;
    try {
      raw = await chatCompletionJson(
        [
          { role: "system", content: resumeBuilderSystemPrompt() },
          ...prior,
          { role: "user", content: resumeTurnMessage(current, latest) },
        ],
        { kind: "resume" }
      );
    } catch (err) {
      hold.refund();
      console.error("[resume] chat turn failed:", err.message);
      return next(err); // openrouter.service marks its errors expose-safe
    }

    const turn = interpretModelTurn(raw);

    // A null document means "nothing changed" — keep the resume exactly as the
    // client sent it rather than round-tripping it through the model's copy.
    const changed = turn.resume != null;
    // Merged over the current document: a model that sends back only the
    // section it touched must not blank the rest (see mergeModelResume).
    const resumeOut = changed ? mergeModelResume(current, turn.resume) : current;

    const reply =
      turn.reply.slice(0, config.resume.maxMessageLength) ||
      (changed
        ? "Updated your resume — take a look on the right."
        : "Got it. What would you like to change?");

    return res.status(200).json({ reply, resume: resumeOut, changed });
  } catch (err) {
    next(err);
  }
}

/**
 * Resume Builder import — the user's existing resume, rebuilt as a document.
 *
 *   POST /api/resume/import  { resumeText }  -> { reply, resume }
 *
 * The text is pasted, or extracted from a PDF in the browser (the server only
 * ever sees plain text). One model call, counted as one Resume Builder
 * message. The result REPLACES the document on the client, where Undo brings
 * the old one back; after that the chat carries on editing it as usual.
 */
export async function importResume(req, res, next) {
  try {
    const { resumeText } = req.body ?? {};
    if (typeof resumeText !== "string" || !resumeText.trim()) {
      return res.status(400).json({ error: "Paste your resume, or upload it as a PDF." });
    }
    const text = resumeText.trim();
    if (text.length < config.minResumeLength) {
      return res.status(400).json({
        error: `That's too short to be a resume. Paste at least ${config.minResumeLength} characters.`,
      });
    }
    if (text.length > config.maxResumeLength) {
      return res.status(400).json({
        error: `That resume is too long. Trim it to ${config.maxResumeLength.toLocaleString("en-US")} characters or fewer.`,
      });
    }
    if (looksLikeNonsense(text)) {
      return res.status(400).json({ error: NOT_A_RESUME_ERROR });
    }

    const hold = await takeQuota(req, res, "resumeMessages");
    if (!hold) return;

    let raw;
    try {
      raw = await chatCompletionJson(
        [
          { role: "system", content: resumeImportSystemPrompt() },
          { role: "user", content: `RESUME TEXT:\n${text}\n\nReturn the JSON.` },
        ],
        { kind: "resume" }
      );
    } catch (err) {
      hold.refund();
      console.error("[resume] import failed:", err.message);
      return next(err);
    }

    const turn = interpretModelTurn(raw);
    const resume = turn.resume ? normalizeResume(turn.resume) : null;
    if (!resume || isResumeEmpty(resume)) {
      hold.refund();
      return res.status(422).json({ error: NOT_A_RESUME_ERROR });
    }

    const reply =
      turn.reply.slice(0, config.resume.maxMessageLength) ||
      "I've put your resume into the template on the right. Tell me what to add or change.";
    return res.status(200).json({ reply, resume });
  } catch (err) {
    next(err);
  }
}
