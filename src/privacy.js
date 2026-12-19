// The board is public: readers without the key see every phone number as its first part and the last two digits.
// A number starts with + or 0, has 8 to 16 digits and may use spaces, slashes or dashes between them. The lookbehind
// keeps timestamps, ids, policy numbers like WH-2291-0042, amounts and times like 19:20 unchanged.
const PHONE = /(?<![\w.:/+-])(?:\+\d|0\d)(?:[ /-]?\d){6,14}(?!\d)/g;
// The other ways people write one: "(+43) 660 0000007", "(0660) 000 00 07", "0660.000.0007", "436600000007", or a value that is nothing but a number.
const OTHER_FORMS = [
  /(?<![\w.:/-])\(?\+\d{1,3}\)?(?:[ ./-]{0,2}\(?\d{1,7}\)?){2,7}(?!\d)/g,
  /\(0\d{2,4}\)(?:[ ./-]?\d){5,10}(?!\d)/g,
  /(?<![\w.:/+-])0\d{2,4}(?:\.\d{2,5}){2,4}(?![\d.])/g,
  /(?<![\w.:/+-])43\d{8,12}(?!\d)/g,
  /(?<=")(?!\d{4}-\d\d-\d\d")[\d(][\d ()./-]{7,}\d(?=")/g,
];

const masked = (match) => {
  const digits = match.replace(/\D/g, '');
  if (digits.length < 8) return match;
  const head = /^\(?\+/.test(match) || /^43\d{8}/.test(digits) ? `+${digits.slice(0, 2)} ${digits.slice(2, 5)}` : digits.slice(0, 4);
  return `${head} ••• •• ${digits.slice(-2)}`;
};

export const maskPhones = (value) => [PHONE, ...OTHER_FORMS].reduce((text, form) => text.replace(form, masked), String(value));

// A phone number in a form maskPhones knows: no brackets or dots, and a + in front of a bare 43.
// "+43 (660) 0000007" and "436600000007" become "+43 660 0000007" and "+436600000007". Any other
// country is never guessed: a wrong guess would phone a stranger abroad.
export function tidyPhone(value) {
  const raw = String(value ?? '').trim();
  if (!/^\+?[\d\s()./-]+$/.test(raw)) return raw;
  const phone = raw.replace(/\(0\)/g, ' ').replace(/[().]/g, ' ').replace(/\s+/g, ' ').trim();
  return /^43\d{8,}$/.test(phone.replace(/\D/g, '')) && !phone.startsWith('+') ? `+${phone}` : phone;
}
