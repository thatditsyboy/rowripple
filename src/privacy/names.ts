/**
 * Names are shown, but some programs put an email address, a phone number or an id into one.
 * The answer depends on the name alone. Comparing names with hidden values would catch more, but
 * then a hidden name would tell the reader that the value exists.
 */
export function looksLikeData(name: string): boolean {
  const plain = name.normalize('NFKC');
  // Nine digits in total, because a daily partition such as events_2026_12_25 has eight.
  return /@|\p{Nd}{5}|[0-9a-f-]{16}/iu.test(plain) || (plain.match(/\p{Nd}/gu)?.length ?? 0) >= 9;
}

/** What a column seems to hold, by its name alone. Only good for a warning: many secrets have harmless names. */
export function seemsToHold(column: string): 'secret' | 'personal' | null {
  const words = column.normalize('NFKC').replace(/([a-z])([A-Z])/g, '$1_$2').toLowerCase();
  if (/passw|passcode|passphrase|(?:^|_)(?:pwd|pass|hash|salt|otp|pin|cookie|jwt)(?:_|$)|secret|token|credential|session_?(?:key|id|data)|api_?key|private_?key|access_?key/.test(words)) return 'secret';
  return /e_?mail|phone|mobile|birth|(?:first|last|full|sur|family|given)_?name|address|street|iban|card_?(?:number|no)|(?:^|_)(?:ssn|ip|dob|tax_id|passport)(?:_|$)/.test(words) ? 'personal' : null;
}

/** Returns a function that gives a name back, or the same numbered stand-in each time if it looks like data. */
export function standIns(what: 'schema' | 'table' | 'column'): (name: string) => string {
  const given = new Map<string, string>();
  return (name) => {
    if (!looksLikeData(name)) return name;
    const standIn = given.get(name) ?? `[hidden ${what} ${given.size + 1}]`;
    given.set(name, standIn);
    return standIn;
  };
}
