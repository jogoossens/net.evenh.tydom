import fs from 'fs';
import path from 'path';

// Texts shown to the user (errors, unavailable reasons) in the Homey's language, from
// locales/*.json. app.ts sets the translator; without it (tests, scripts) English.
type Tokens = Record<string, string | number>;
type Translator = (key: string, tokens?: Tokens) => string;

let translator: Translator | undefined;

export const setTranslator = (fn: Translator) => {
  translator = fn;
};

// The app's locales, next to the compiled code; the source tree's when run from a build.
const ENGLISH_FILES = [
  path.join(__dirname, '..', '..', 'locales', 'en.json'),
  path.join(__dirname, '..', 'locales', 'en.json'),
];
const lookup = (file: string, key: string) => {
  try {
    return key
      .split('.')
      .reduce<unknown>(
        (node, part) => (node as Record<string, unknown> | undefined)?.[part],
        JSON.parse(fs.readFileSync(file, 'utf8')),
      );
  } catch {
    return undefined;
  }
};
const fromEnglish = (key: string, tokens: Tokens = {}) => {
  const text = ENGLISH_FILES.map((file) => lookup(file, key)).find(
    (found) => typeof found === 'string',
  );
  if (typeof text !== 'string') return key;
  return Object.entries(tokens).reduce(
    (s, [name, value]) => s.split(`__${name}__`).join(String(value)),
    text,
  );
};

export const t = (key: string, tokens?: Tokens) =>
  translator ? translator(key, tokens) : fromEnglish(key, tokens);
