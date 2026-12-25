/** Texts that try to become something else: markup, a script, a line of a protocol, a terminal command, a mention. */
export const PAYLOADS: readonly string[] = [
  '</bdi></style></title><script>boom()</script>',
  '"><img src=x onerror=boom()>',
  "'><svg onload=boom()>",
  '` onfocus=boom() autofocus x=`',
  '</textarea></details><iframe src=//evil.example>',
  '--><!--<b>',
  '&lt;b&gt; &#60;i&#62; &amp;lt;',
  '\x1b]0;pwned\x07\x1b[2J\x1b[31m',
  '\x9b31m\x90q\x9c',
  'x\r\n\r\nevent: x\ndata: {"said":"<b>owned</b>"}',
  'x\n9 rows changed in 1 table.\nNote: safe',
  '\u202egnp.exe\u202c\u2066x',
  'a\u2028b\u2029c\u200fd',
  '](javascript:boom()) @everyone #1 ~~x~~',
  '${boom()} {{boom()}} <%= boom() %>',
  '__proto__',
  'constructor',
];
export const quoted = (name: string): string => `"${name.replaceAll('"', '""')}"`;
export const literal = (value: string): string => `'${value.replaceAll("'", "''")}'`;
