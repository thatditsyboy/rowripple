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
