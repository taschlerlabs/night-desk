// Numbers as words: speech recognition writes "twenty five minutes" and "25 minutes", so both are read as digits.
const NUMBER_WORDS = {
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12, thirteen: 13, fourteen: 14,
  fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19, twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90,
};
const TENS = 'twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety';
const COMPOUND = new RegExp(String.raw`\b(${TENS})[\s-]+(one|two|three|four|five|six|seven|eight|nine)\b`, 'g');
const SINGLE = new RegExp(String.raw`\b(${Object.keys(NUMBER_WORDS).join('|')})\b`, 'g');

// Expects lower case: "twenty five minutes" -> "25 minutes", "two hours" -> "2 hours".
export const withDigits = (text) => text
  .replace(COMPOUND, (m, tens, unit) => String(NUMBER_WORDS[tens] + NUMBER_WORDS[unit]))
  .replace(SINGLE, (word) => String(NUMBER_WORDS[word]));
