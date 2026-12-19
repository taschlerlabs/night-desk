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

// A phone number in a form maskPhones knows: no brackets or dots, and a + in front of a bare country code.
// "+43 (660) 0000007" and "436600000007" become "+43 660 0000007" and "+436600000007". Anything else stays as it is.
export function tidyPhone(value) {
  const raw = String(value ?? '').trim();
  if (!/^\+?[\d\s()./-]+$/.test(raw)) return raw;
  const phone = raw.replace(/\(0\)/g, ' ').replace(/[().]/g, ' ').replace(/\s+/g, ' ').trim();
  return /^[1-9]\d{9,}$/.test(phone.replace(/\D/g, '')) && !phone.startsWith('+') ? `+${phone}` : phone;
}
