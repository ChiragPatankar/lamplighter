import { readFileSync } from 'node:fs';
import { resolveRepo } from './paths.ts';

/** The Saboteur's settings (the `saboteur` section). */
export interface SaboteurConfig {
  /** Attack every file that passes inspection; `--no-saboteur` turns it off for a shift. */
  enabled: boolean;
  /** Command that runs one property test file in the target repo; the test file's path is appended. */
  command: string;
  /** Wall-clock limit for the crew's run of the Saboteur's test, in seconds; then it is killed. */
  timeoutSeconds: number;
}

/** The SonarQube Watch's settings (the `sonar` section). */
export interface SonarConfig {
  /** Watch SonarQube's analysis of every pushed batch; `--no-sonar` turns it off for a shift. Needs `--push`. */
  enabled: boolean;
  /** SonarQube's base URL, e.g. https://sonarcloud.io. */
  host: string;
  projectKey: string;
  /** The main branch: it only moves forward, as a fast-forward, once SonarQube has passed what it would receive. */
  branch: string;
  /** The branch the crew pushes its work to, opened as one pull request into `branch` for SonarQube to analyze. */
  workBranch: string;
  /** Push once after this many newly lit files. */
  batchSize: number;
  /** A pushed batch with no analysis after this long counts as unanalyzed. */
  analysisTimeoutMinutes: number;
  /** Tirion's attempts at fixing one file's findings. */
  maxFixAttempts: number;
  /**
   * Settle once this many pushed batches wait in the pull request and the crew can clear every blocker: stop starting
   * new files, push the fixes and wait for SonarQube until it passes them. 0 turns settling off.
   */
  settleAfterBatches: number;
}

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
  /** GitHub's CLI, which opens the night's pull request; the LAMPLIGHTER_GH_BIN environment variable overrides it. */
  ghBin: string;
  /** Attempts per file before it is held. */
  maxAttempts: number;
  /** Wall-clock limit for one Tirion run, in seconds. */
  timeoutSeconds: number;
  saboteur: SaboteurConfig;
  sonar: SonarConfig;
}

type RawConfig = Partial<Omit<LamplighterConfig, 'saboteur' | 'sonar'>> & {
  saboteur?: Partial<SaboteurConfig>;
  sonar?: Partial<SonarConfig>;
};

export const DEFAULT_CONFIG_FILE = 'lamplighter.config.json';
export const DEFAULT_TIRION_BIN = 'tirion';

const DEFAULTS = {
  repo: '../ramda',
  include: ['source', 'source/internal'],
  exclude: ['source/index.js'],
  typecheck: 'npm run typecheck',
  test: "BABEL_ENV=cjs npx mocha --require ./test/setup/register.cjs --reporter dot 'test/*.js'",
  tirionBin: DEFAULT_TIRION_BIN,
  ghBin: 'gh',
  maxAttempts: 2,
  timeoutSeconds: 900,
  saboteur: {
    enabled: true,
    // Mocha's default 2 s per test would fail a slow but correct property test.
    command: 'BABEL_ENV=cjs npx mocha --require ./test/setup/register.cjs --timeout 20000',
    timeoutSeconds: 120,
  },
  sonar: {
    enabled: true,
    host: 'https://sonarcloud.io',
    projectKey: 'ChiragPatankar_ramda',
    branch: 'master',
    workBranch: 'night-shift',
    batchSize: 8,
    analysisTimeoutMinutes: 20,
    maxFixAttempts: 1,
    settleAfterBatches: 3,
  },
};

const BRANCH_CHARACTERS = /^[A-Za-z0-9._/-]+$/;

/** Throws unless `value` is a branch name git and gh take as it is: no option, no `..`, only plain characters. */
function checkBranch(value: unknown, key: string, configPath: string): void {
  const usable =
    typeof value === 'string' && value !== '' && BRANCH_CHARACTERS.test(value) && !value.includes('..') && !value.startsWith('-');
  if (!usable) {
    throw new TypeError(
      `sonar.${key} must be a branch name of letters, digits, ".", "_", "/" and "-", without ".." and not starting with "-", in ${configPath}`,
    );
  }
}

/**
 * The sonar section merged over the defaults, with a usable host, branch names and positive whole numbers; otherwise
 * this throws.
 */
function sonarConfig(raw: Partial<SonarConfig> | undefined, configPath: string): SonarConfig {
  const sonar = { ...DEFAULTS.sonar, ...raw };
  let protocol: string;
  try {
    protocol = new URL(sonar.host).protocol;
  } catch {
    protocol = '';
  }
  if (protocol !== 'https:' && protocol !== 'http:') {
    throw new TypeError(`sonar.host must be an http(s) URL in ${configPath}, got "${String(sonar.host)}"`);
  }
  checkBranch(sonar.branch, 'branch', configPath);
  checkBranch(sonar.workBranch, 'workBranch', configPath);
  if (sonar.workBranch === sonar.branch) {
    throw new TypeError(`sonar.workBranch must differ from sonar.branch in ${configPath}`);
  }
  for (const key of ['batchSize', 'analysisTimeoutMinutes'] as const) {
    if (!Number.isInteger(sonar[key]) || sonar[key] < 1) {
      throw new TypeError(`sonar.${key} must be a whole number of 1 or more in ${configPath}`);
    }
  }
  for (const key of ['maxFixAttempts', 'settleAfterBatches'] as const) {
    if (!Number.isInteger(sonar[key]) || sonar[key] < 0) {
      throw new TypeError(`sonar.${key} must be a whole number of 0 or more in ${configPath}`);
    }
  }
  return sonar;
}

/**
 * Reads the config file; relative `repo` paths resolve against the file's directory. The repo must be a git
 * repository inside the folder that holds the config file's folder (see resolveRepo); otherwise this throws.
 */
export function loadConfig(
  configPath: string = DEFAULT_CONFIG_FILE,
  env: NodeJS.ProcessEnv = process.env,
): LamplighterConfig {
  const raw = JSON.parse(readFileSync(configPath, 'utf8')) as RawConfig;
  const merged = { ...DEFAULTS, ...raw };
  if (typeof merged.repo !== 'string') {
    throw new TypeError(`repo must be a string in ${configPath}`);
  }
  return {
    ...merged,
    saboteur: { ...DEFAULTS.saboteur, ...raw.saboteur },
    sonar: sonarConfig(raw.sonar, configPath),
    repo: resolveRepo(configPath, merged.repo),
    tirionBin: env.LAMPLIGHTER_TIRION_BIN ?? merged.tirionBin,
    ghBin: env.LAMPLIGHTER_GH_BIN ?? merged.ghBin,
  };
}
