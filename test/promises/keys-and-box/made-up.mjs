// Made-up cases from a fixed seed: every run, on every computer, tries the same ones.

const LETTERS = 'abcdefghijklmnopqrstuvwxyz0123456789';

export function madeUp(seed) {
  let state = seed >>> 0;
  // mulberry32: small, and the same numbers everywhere
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  /** A whole number from min to max, both counted. */
  const number = (min, max) => min + Math.floor(next() * (max - min + 1));
  /** One of the list, or one letter of a string. */
  const pick = (list) => list[number(0, list.length - 1)];
  /** A word of this length from these letters. */
  const text = (length, letters = LETTERS) => Array.from({ length }, () => pick(letters)).join('');
  return { number, pick, text };
}
