import { useEffect, useRef, useState } from "react";
import Icon from "./Icon.jsx";
import {
  MAX_RESUME_LENGTH,
  MIN_RESUME_LENGTH,
  RESUME_MAX_MESSAGE_LENGTH,
} from "../constants.js";
import styles from "./ResumeChatPanel.module.css";

// Opens the import box instead of sending a message.
const IMPORT_SUGGESTION = "Paste my existing resume and reformat it";

const SUGGESTIONS = [
  "I'm a frontend developer with 4 years' experience — help me start",
  "Make my summary shorter and more specific",
  "Rewrite my bullets to lead with impact",
  "Tailor this resume for a senior role",
];

/**
 * The left half of the Resume Builder: the conversation with the AI.
 *
 * While a turn is in flight (`busy`) the Send button becomes a Stop button. The
 * parent owns what Stop actually does — this component only reports the click.
 */
export default function ResumeChatPanel({
  messages,
  busy,
  error,
  onSend,
  onStop,
  onRetry,
  // Set when the error is the plan's daily allowance: "See plans" replaces
  // "Try again", which couldn't succeed.
  onOpenPlans,
  // "18 of 20 AI messages left today", or "" when unlimited.
  allowance = "",
  // Import an existing resume: ({ text } | { file }) => Promise<null |
  // { error, plan? }>. null = imported (the box closes), else what went wrong.
  onImport,
}) {
  const [draft, setDraft] = useState("");
  // "Import resume" mode: the composer becomes a paste box.
  const [importOpen, setImportOpen] = useState(false);
  const [pasted, setPasted] = useState("");
  const [importError, setImportError] = useState(null);
  const fileRef = useRef(null);
  const pasteRef = useRef(null);

  useEffect(() => {
    if (importOpen) pasteRef.current?.focus();
  }, [importOpen]);

  function openImport() {
    if (busy) return;
    setImportError(null);
    setImportOpen(true);
  }

  function closeImport() {
    setImportOpen(false);
    setImportError(null);
  }

  async function runImport(source) {
    setImportError(null);
    const outcome = await onImport(source);
    if (outcome == null) {
      setPasted("");
      setImportOpen(false);
    } else if (outcome.error) {
      setImportError(outcome);
    }
  }

  function submitPaste(e) {
    e?.preventDefault();
    if (busy) return;
    const text = pasted.trim();
    if (text.length < MIN_RESUME_LENGTH) {
      setImportError({
        error: `That's too short to be a resume. Paste at least ${MIN_RESUME_LENGTH} characters.`,
      });
      return;
    }
    runImport({ text });
  }

  function handleFile(e) {
    const file = e.target.files?.[0];
    e.target.value = ""; // so the same file can be picked again after an error
    if (file && !busy) runImport({ file });
  }
  const listRef = useRef(null);
  const textareaRef = useRef(null);

  // Keep the newest message in view as the conversation grows.
  useEffect(() => {
    const el = listRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [messages, busy]);

  // Return focus to the composer when the AI finishes, so the user can keep
  // typing without reaching for the mouse.
  useEffect(() => {
    if (!busy) textareaRef.current?.focus();
  }, [busy]);

  function submit(e) {
    e?.preventDefault();
    const text = draft.trim();
    if (!text || busy) return;
    setDraft("");
    onSend(text);
  }

  function handleKeyDown(e) {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      submit();
    }
  }

  function useSuggestion(text) {
    if (busy) return;
    if (text === IMPORT_SUGGESTION) {
      openImport();
      return;
    }
    onSend(text);
  }

  const canSend = draft.trim().length > 0 && !busy;
  const showSuggestions = messages.filter((m) => m.role === "user").length === 0;

  return (
    <div className={styles.panel}>
      <div className={styles.messages} ref={listRef}>
        {messages.map((m) =>
          m.role === "note" ? (
            <p key={m.id} className={styles.note} role="status">
              {m.text}
            </p>
          ) : (
            <div
              key={m.id}
              className={`${styles.message} ${
                m.role === "user" ? styles.user : styles.assistant
              }`}
            >
              <span className={styles.role}>
                {m.role === "user" ? "You" : "Resume assistant"}
              </span>
              {/* Model output is rendered as text, never HTML. */}
              <p className={styles.text}>{m.text}</p>
            </div>
          )
        )}

        {busy && (
          <div className={`${styles.message} ${styles.assistant}`} aria-hidden="true">
            <span className={styles.role}>Resume assistant</span>
            <p className={styles.typing}>
              <span className={styles.dot} />
              <span className={styles.dot} />
              <span className={styles.dot} />
            </p>
          </div>
        )}

        {showSuggestions && !busy && !importOpen && (
          <div className={styles.suggestions}>
            <p className={styles.suggestionLabel}>Try one of these</p>
            {SUGGESTIONS.map((s) => (
              <button
                key={s}
                type="button"
                className={styles.suggestion}
                onClick={() => useSuggestion(s)}
              >
                <Icon name={s === IMPORT_SUGGESTION ? "fileText" : "sparkles"} />
                <span>{s}</span>
              </button>
            ))}
          </div>
        )}
      </div>

      {error && (
        <div
          className={`${onOpenPlans ? "warn-banner" : "error-banner"} ${styles.error}`}
          role="alert"
        >
          <Icon name={onOpenPlans ? "lock" : "alert"} />
          <span>{error}</span>
          {onOpenPlans ? (
            <button type="button" className="btn-ghost" onClick={onOpenPlans}>
              See plans
            </button>
          ) : (
            onRetry && (
              <button type="button" className="btn-ghost" onClick={onRetry}>
                Try again
              </button>
            )
          )}
        </div>
      )}

      {importOpen ? (
        <form className={styles.composer} onSubmit={submitPaste}>
          <div className={styles.importHead}>
            <label className={styles.importLabel} htmlFor="resume-import-input">
              Paste your resume
            </label>
            <button type="button" className="link-btn" onClick={closeImport} disabled={busy}>
              Cancel
            </button>
          </div>
          <p className={styles.importHint}>
            The AI puts it into this template and keeps your roles, dates and
            numbers as written. It replaces what's on the page; Undo brings that
            back.
          </p>
          {importError && (
            <div className={importError.plan ? "warn-banner" : "error-banner"} role="alert">
              <Icon name={importError.plan ? "lock" : "alert"} />
              <span>{importError.error}</span>
              {importError.plan && onOpenPlans && (
                <button type="button" className="btn-ghost" onClick={onOpenPlans}>
                  See plans
                </button>
              )}
            </div>
          )}
          <textarea
            id="resume-import-input"
            ref={pasteRef}
            className={styles.input}
            value={pasted}
            onChange={(e) => setPasted(e.target.value.slice(0, MAX_RESUME_LENGTH))}
            placeholder="Copy everything from your resume and paste it here"
            rows={8}
            maxLength={MAX_RESUME_LENGTH}
            disabled={busy}
          />
          <input
            ref={fileRef}
            type="file"
            accept=".pdf,.txt,.md,application/pdf,text/plain"
            className="sr-only"
            tabIndex={-1}
            aria-hidden="true"
            onChange={handleFile}
          />
          <div className={styles.composerBar}>
            <button
              type="button"
              className="btn-ghost"
              onClick={() => fileRef.current?.click()}
              disabled={busy}
            >
              <Icon name="upload" />
              Upload PDF
            </button>
            {busy ? (
              <button type="button" className={styles.stopBtn} onClick={onStop}>
                <Icon name="stop" />
                Stop
              </button>
            ) : (
              <button type="submit" className="btn-primary" disabled={!pasted.trim()}>
                <Icon name="sparkles" />
                Import
              </button>
            )}
          </div>
        </form>
      ) : (
      <form className={styles.composer} onSubmit={submit}>
        <label className="sr-only" htmlFor="resume-chat-input">
          Message the resume assistant
        </label>
        <textarea
          id="resume-chat-input"
          ref={textareaRef}
          className={styles.input}
          value={draft}
          onChange={(e) => setDraft(e.target.value.slice(0, RESUME_MAX_MESSAGE_LENGTH))}
          onKeyDown={handleKeyDown}
          placeholder={
            busy
              ? "The assistant is writing…"
              : "Tell the assistant about your experience, or ask for a change"
          }
          rows={3}
          maxLength={RESUME_MAX_MESSAGE_LENGTH}
          disabled={busy}
        />

        <div className={styles.composerBar}>
          <span className={styles.hint}>
            {onImport && !busy && (
              <button type="button" className={styles.importLink} onClick={openImport}>
                <Icon name="fileText" />
                Import resume
              </button>
            )}
            {busy
              ? "Editing is locked while the assistant writes."
              : allowance
                ? `Enter to send · ${allowance}`
                : "Enter to send"}
          </span>

          {busy ? (
            <button type="button" className={styles.stopBtn} onClick={onStop}>
              <Icon name="stop" />
              Stop
            </button>
          ) : (
            <button type="submit" className="btn-primary" disabled={!canSend}>
              <Icon name="send" />
              Send
            </button>
          )}
        </div>
      </form>
      )}
    </div>
  );
}
