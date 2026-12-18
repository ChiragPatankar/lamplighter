import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

/** The target repo and how to check it, read from lamplighter.config.json. */
export interface LamplighterConfig {
  /** Absolute path to the target repo. */
  repo: string;
  /** Directories (relative to the repo) whose .js files are migrated. */
  include: string[];
  exclude: string[];
  /** Shell command that type-checks the target repo. */
  typecheck: string;
  /** Shell command that runs the target repo's full test suite. */
  test: string;
  /** Tirion binary; the LAMPLIGHTER_TIRION_BIN environment variable overrides it. */
  tirionBin: string;
  /** Attempts per file before it is held. */
  maxAttempts: number;
  /** Wall-clock limit for one Tirion run, in seconds. */
  timeoutSeconds: number;
}

export const DEFAULT_CONFIG_FILE = 'lamplighter.config.json';

const DEFAULTS = {
  repo: '../ramda',
  include: ['source', 'source/internal'],
  exclude: ['source/index.js'],
  typecheck: 'npm run typecheck',
  test: "BABEL_ENV=cjs npx mocha --require ./test/setup/register.cjs --reporter dot 'test/*.js'",
  tirionBin: 'tirion',
  maxAttempts: 2,
  timeoutSeconds: 900,
};

/** Reads the config file; relative `repo` paths resolve against the file's directory. */
export function loadConfig(
  configPath: string = DEFAULT_CONFIG_FILE,
  env: NodeJS.ProcessEnv = process.env,
): LamplighterConfig {
  const raw = JSON.parse(readFileSync(configPath, 'utf8')) as Partial<LamplighterConfig>;
  const merged = { ...DEFAULTS, ...raw };
  return {
    ...merged,
    repo: resolve(dirname(resolve(configPath)), merged.repo),
    tirionBin: env.LAMPLIGHTER_TIRION_BIN ?? merged.tirionBin,
  };
}
