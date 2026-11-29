import test from "node:test";
import assert from "node:assert/strict";
import { looksLikeNonsense } from "../src/textQuality.js";

const NONSENSE = [
  "asdf",
  "asdfghjkl",
  "sdkjfhsdkjfh",
  "jfkdlsa jfkdls qwer",
  "???",
  "....",
  "12345",
  "aaaaaaa",
  "hahahahaha",
  "test test test test",
  "jk lk mn",
];

const REAL = [
  "I led the migration from REST to GraphQL and cut page load time by 40%.",
  "Python, Django, Postgres",
  "I used AWS, SQL and K8s to scale it.",
  "My strengths are rhythm and twelfths of a second.", // long consonant runs, still words
  "I'd start by clarifying the requirements with the stakeholders.",
  "Honestly I'm not sure, but I would look at the logs first.",
  "Visit www.example.com for my portfolio. I built it with React and CSS.",
  "Je travaille comme ingénieur logiciel depuis cinq ans.",
  "我是一名软件工程师",
  "C++",
  "R",
  "a2",
];

test("flags keyboard mashing, symbols and repetition", () => {
  for (const t of NONSENSE) assert.equal(looksLikeNonsense(t), true, t);
});

test("lets real answers through, including short and technical ones", () => {
  for (const t of REAL) assert.equal(looksLikeNonsense(t), false, t);
});

test("bare filler words only with { fillers: true }", () => {
  for (const t of ["idk", "test", "lol", "ok", "Hello!", "n/a"]) {
    assert.equal(looksLikeNonsense(t, { fillers: true }), true, t);
  }
  // The resume chat doesn't use fillers: "hi" or "ok" is a normal thing to say.
  assert.equal(looksLikeNonsense("hi"), false);
  assert.equal(looksLikeNonsense("ok"), false);
  // A filler inside a real answer is fine.
  assert.equal(looksLikeNonsense("idk the exact number, but it was around 20%", { fillers: true }), false);
});

test("empty and non-string input are left to the caller's own checks", () => {
  assert.equal(looksLikeNonsense(""), false);
  assert.equal(looksLikeNonsense("   "), false);
  assert.equal(looksLikeNonsense(null), false);
});
