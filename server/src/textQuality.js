/**
 * Cheap, model-free checks for text that isn't a real attempt at anything:
 * keyboard mashing ("asdfjkl"), random characters ("???", "1234"), one word
 * repeated ("test test test"), or a bare filler reply ("idk", "lol").
 *
 * Runs before any model call, so a nonsense message costs no model call and no
 * quota. Deliberately conservative: a false "that's not an answer" on a real
 * one is far worse than letting some junk through (the interviewer prompt has
 * a second, model-side check for what this misses — see NOT_AN_ANSWER).
 *
 * Pure; unit-tested in test/textQuality.test.js.
 */

const VOWELS = /[aeiouy]/;
const KEYBOARD_ROWS = ["qwertyuiop", "asdfghjkl", "zxcvbnm", "1234567890"];

// Whole-message replies that are never an answer to an interview question.
// Only for interview answers and job descriptions, never the resume chat,
// where "hi" or "ok" is a perfectly normal thing to say.
const FILLERS = new Set([
  "test", "testing", "tests", "asdf", "idk", "dunno", "lol", "lmao", "haha",
  "hahaha", "hehe", "hi", "hello", "hey", "yo", "sup", "ok", "okay", "k",
  "kk", "hmm", "hmmm", "umm", "um", "uh", "blah", "meh", "whatever", "nothing",
  "na", "n/a", "no", "yes", "yeah", "nah", "nope", "yep", "idc", "bruh",
  "random", "something", "stuff", "abc", "xyz", "foo", "bar", "pass",
]);

function isKeyboardRun(word) {
  if (word.length < 4) return false;
  return KEYBOARD_ROWS.some((row) => {
    const rev = [...row].reverse().join("");
    return row.includes(word) || rev.includes(word);
  });
}

/** Does a lowercase letters-only token look like it could be a word? */
function plausibleWord(word) {
  if (/(.)\1\1/.test(word)) return false; // "aaa", "zzzz"
  if (isKeyboardRun(word)) return false; // "asdf", "hjkl", "poiu"
  if (/[^aeiouy]{6,}/.test(word)) return false; // "sdkjfh" — English tops out at 5 ("ngths")
  if (word.length > 25) return false;
  if (word.length >= 5 && !VOWELS.test(word)) return false;
  return true;
}

/**
 * @param {string} text
 * @param {{ fillers?: boolean }} [opts]  `fillers`: also reject a reply that is
 *   nothing but a filler word ("idk", "test"). On for interview answers and
 *   job descriptions, off for the resume chat.
 * @returns {boolean} true when the text looks like nonsense
 */
export function looksLikeNonsense(text, opts = {}) {
  if (typeof text !== "string") return false;
  const trimmed = text.trim();
  if (!trimmed) return false; // emptiness is the caller's own check

  // No letters at all: "???", "....", "12345".
  if (!/\p{L}/u.test(trimmed)) return true;

  const lower = trimmed.toLowerCase();

  // Only judge Latin-script text; anything else gets the benefit of the doubt.
  const letters = lower.replace(/[^\p{L}]/gu, "");
  const latin = letters.replace(/[^a-z]/g, "");
  if (latin.length < letters.length * 0.8) return false;

  if (opts.fillers) {
    const bare = lower.replace(/[^a-z/ ]/g, "").replace(/\s+/g, " ").trim();
    if (FILLERS.has(bare)) return true;
  }

  // One or two distinct letters over a run: "aaaaa", "hahahaha", "jjjkkk".
  if (latin.length >= 4 && new Set(latin).size <= 2) return true;

  const words = lower.match(/[a-z]+/g) ?? [];
  // All-caps tokens in the original (SQL, AWS, HTML) are acronyms, not mash.
  const acronyms = new Set(
    (trimmed.match(/\b[A-Z0-9]{2,6}s?\b/g) ?? []).map((w) => w.toLowerCase())
  );
  const judged = words.filter(
    (w) => w.length >= 3 && !acronyms.has(w) && !(w.length <= 4 && !VOWELS.test(w))
  );

  // The same word over and over: "test test test test".
  if (words.length >= 4 && new Set(words).size / words.length <= 0.25) return true;

  if (judged.length === 0) {
    // Only short tokens left. One on its own ("C++", "R", "Go") can be a real
    // answer; several with no vowel between them ("jk lk mn") are not.
    return words.length >= 2 && !words.some((w) => VOWELS.test(w));
  }
  const bad = judged.filter((w) => !plausibleWord(w)).length;
  return bad / judged.length >= 0.5;
}
