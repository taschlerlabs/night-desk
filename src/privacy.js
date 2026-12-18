// The board is public: readers without the key see every phone number as its first part and the last two digits.
// A number starts with + or 0, has 8 to 16 digits and may use spaces, slashes or dashes between them. The lookbehind
// keeps timestamps, ids, policy numbers like WH-2291-0042, amounts and times like 19:20 unchanged.
const PHONE = /(?<![\w.:/+-])(?:\+\d|0\d)(?:[ /-]?\d){6,14}(?!\d)/g;

export function maskPhones(value) {
  return String(value).replace(PHONE, (match) => {
    const digits = match.replace(/\D/g, '');
    const head = match.startsWith('+') ? `+${digits.slice(0, 2)} ${digits.slice(2, 5)}` : digits.slice(0, 4);
    return `${head} ••• •• ${digits.slice(-2)}`;
  });
}
