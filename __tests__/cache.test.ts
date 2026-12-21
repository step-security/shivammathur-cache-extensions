import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {jest} from '@jest/globals';

const exec = jest.fn() as jest.MockedFunction<
  (command: string, args?: string[]) => Promise<number>
>;
const info = jest.fn() as jest.MockedFunction<(message: string) => void>;
const setFailed = jest.fn() as jest.MockedFunction<(message: string) => void>;
const warning = jest.fn() as jest.MockedFunction<(message: string) => void>;
const coreError = jest.fn() as jest.MockedFunction<(message: string) => void>;
const axiosPost = jest.fn() as jest.MockedFunction<
  (
    url: string,
    body?: Record<string, string>,
    config?: {timeout?: number}
  ) => Promise<unknown>
>;
const getInput = jest.fn() as jest.MockedFunction<
  (name: string, required?: boolean) => Promise<string>
>;
const parseVersion = jest.fn() as jest.MockedFunction<
  (version: string) => Promise<string>
>;
const readEnv = jest.fn() as jest.MockedFunction<
  (name: string) => Promise<string>
>;
const readPHPVersion = jest.fn() as jest.MockedFunction<() => Promise<string>>;
const restoreCache = jest.fn() as jest.MockedFunction<
  (
    paths: string[],
    primaryKey: string,
    restoreKeys?: string[]
  ) => Promise<string | undefined>
>;
const saveCache = jest.fn() as jest.MockedFunction<
  (paths: string[], key: string) => Promise<number>
>;

class ValidationError extends Error {}
class ReserveCacheError extends Error {}

jest.unstable_mockModule('@actions/exec', () => ({
  exec
}));

jest.unstable_mockModule('@actions/core', () => ({
  error: coreError,
  info,
  setFailed,
  warning
}));

jest.unstable_mockModule('axios', () => ({
  default: {post: axiosPost},
  isAxiosError: (error: unknown): boolean =>
    (error as {isAxiosError?: boolean} | undefined)?.isAxiosError === true
}));

jest.unstable_mockModule('@actions/cache', () => ({
  ReserveCacheError,
  ValidationError,
  restoreCache,
  saveCache
}));

jest.unstable_mockModule('setup-php/lib/utils.js', () => ({
  getInput,
  parseVersion,
  readEnv,
  readPHPVersion
}));

const cache = await import('../src/cache.js');
const utils = await import('../src/utils.js');

type TestDirs = {
  root: string;
  runnerTemp: string;
  toolCache: string;
  cacheDir: string;
};

function createTestDirs(): TestDirs {
  const root = mkdtempSync(join(tmpdir(), 'shivammathur-cache-extensions-'));
  const runnerTemp = join(root, 'runner-temp');
  const toolCache = join(root, 'tool-cache');

  mkdirSync(runnerTemp, {recursive: true});
  mkdirSync(toolCache, {recursive: true});

  const cacheDir = join(toolCache, 'deps', 'x86_64-20230831');
  writeFileSync(join(runnerTemp, 'deps-dir'), cacheDir);
  return {root, runnerTemp, toolCache, cacheDir};
}

function removeTestDirs(dirs: TestDirs): void {
  rmSync(dirs.root, {recursive: true, force: true});
}

function setActionInputs(
  version: string,
  extensions: string,
  key: string
): void {
  parseVersion.mockResolvedValue(version);
  readPHPVersion.mockResolvedValue(version);
  getInput.mockImplementation(async (name: string): Promise<string> => {
    if (name === 'extensions') {
      return extensions;
    }

    if (name === 'key') {
      return key;
    }

    return '';
  });
}

function writeKeyOutput(runnerTemp: string, key: string): void {
  writeFileSync(join(runnerTemp, 'key'), key);
}

function toFileHref(path: string): string {
  return pathToFileURL(path).href;
}

const SUBSCRIPTION_ENV_KEYS = [
  'GITHUB_EVENT_PATH',
  'GITHUB_SERVER_URL',
  'GITHUB_REPOSITORY',
  'GITHUB_ACTION_REPOSITORY'
];

describe('cache.ts', () => {
  let dirs: TestDirs;
  let environment: Record<string, string>;
  let savedSubscriptionEnv: Record<string, string | undefined>;

  beforeEach(() => {
    jest.clearAllMocks();
    dirs = createTestDirs();

    // The subscription check reads these, so keep the tests independent of
    // the environment they run in (CI sets GITHUB_EVENT_PATH for a public repo).
    savedSubscriptionEnv = {};
    for (const key of SUBSCRIPTION_ENV_KEYS) {
      savedSubscriptionEnv[key] = process.env[key];
      delete process.env[key];
    }
    axiosPost.mockResolvedValue({});

    exec.mockResolvedValue(0);
    restoreCache.mockResolvedValue(undefined);
    saveCache.mockResolvedValue(1);
    environment = {
      RUNNER_TEMP: dirs.runnerTemp,
      RUNNER_TOOL_CACHE: dirs.toolCache
    };
    readEnv.mockImplementation(
      async (name: string): Promise<string> => environment[name] ?? ''
    );
  });

  afterEach(() => {
    removeTestDirs(dirs);
    jest.restoreAllMocks();
    for (const key of SUBSCRIPTION_ENV_KEYS) {
      if (savedSubscriptionEnv[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = savedSubscriptionEnv[key];
      }
    }
  });

  it('runs the data script without dependency caching for skipped PHP versions', async () => {
    setActionInputs('5.4', 'xdebug, pcov', 'cache-v1');

    await cache.run();

    expect(exec).toHaveBeenCalledWith('bash', [
      utils.SCRIPT_PATH,
      'data',
      'xdebug, pcov',
      '5.4',
      'cache-v1',
      'false',
      'false'
    ]);
    expect(restoreCache).not.toHaveBeenCalled();
  });

  it('passes cache-sharing environment flags to the data script', async () => {
    setActionInputs('5.4', 'xdebug, pcov', 'cache-v1');
    environment['share-cache-across-jobs'] = 'true';
    environment['share-cache-across-workflows'] = 'true';

    await cache.run();

    expect(exec).toHaveBeenCalledWith('bash', [
      utils.SCRIPT_PATH,
      'data',
      'xdebug, pcov',
      '5.4',
      'cache-v1',
      'true',
      'true'
    ]);
  });

  it('skips dependency handling for unsupported PHP versions', async () => {
    await cache.handleDependencies('xdebug', '5.5', 'linux');

    expect(restoreCache).not.toHaveBeenCalled();
    expect(exec).not.toHaveBeenCalled();
    expect(saveCache).not.toHaveBeenCalled();
  });

  it('skips dependency handling on unsupported platforms', async () => {
    await cache.handleDependencies('xdebug', '8.3', 'win32');

    expect(restoreCache).not.toHaveBeenCalled();
    expect(exec).not.toHaveBeenCalled();
    expect(saveCache).not.toHaveBeenCalled();
  });

  it('runs dependency restoration without saving when the cache already exists', async () => {
    writeKeyOutput(dirs.runnerTemp, 'cache-v2');
    restoreCache.mockResolvedValue('cache-hit');

    await cache.handleDependencies('xdebug', '8.3', 'linux');

    expect(restoreCache).toHaveBeenCalledWith(
      [dirs.cacheDir],
      'cache-v2-deps',
      ['cache-v2-deps']
    );
    expect(exec).toHaveBeenCalledWith('bash', [
      utils.SCRIPT_PATH,
      'dependencies',
      'xdebug',
      '8.3'
    ]);
    expect(saveCache).not.toHaveBeenCalled();
  });

  it('resolves dependencies using unversioned extension names', async () => {
    writeKeyOutput(dirs.runnerTemp, 'cache-versioned');
    restoreCache.mockResolvedValue('cache-hit');

    await cache.handleDependencies(
      'redis-5.3.7, memcached-3.2.0, xdebug-beta',
      '8.3',
      'linux'
    );

    expect(exec).toHaveBeenCalledWith('bash', [
      utils.SCRIPT_PATH,
      'dependencies',
      'redis,memcached,xdebug',
      '8.3'
    ]);
  });

  it('skips cache save when the dependency directory does not exist', async () => {
    writeKeyOutput(dirs.runnerTemp, 'cache-v3');

    await cache.handleDependencies('xdebug', '8.3', 'linux');

    expect(saveCache).not.toHaveBeenCalled();
  });

  it('saves the dependency cache when the directory exists and no cache is restored', async () => {
    writeKeyOutput(dirs.runnerTemp, 'cache-v4');
    mkdirSync(dirs.cacheDir, {recursive: true});

    await cache.handleDependencies('xdebug', '8.3', 'linux');

    expect(saveCache).toHaveBeenCalledWith(
      [dirs.cacheDir],
      'cache-v4-deps'
    );
  });

  it('falls back to a secondary cache key when the first save fails', async () => {
    writeKeyOutput(dirs.runnerTemp, 'cache-v5');
    mkdirSync(dirs.cacheDir, {recursive: true});
    saveCache
      .mockRejectedValueOnce(new Error('primary save failed'))
      .mockResolvedValueOnce(1);

    await cache.handleDependencies('xdebug', '8.3', 'linux');

    expect(saveCache).toHaveBeenNthCalledWith(
      1,
      [dirs.cacheDir],
      'cache-v5-deps'
    );
    expect(saveCache).toHaveBeenNthCalledWith(
      2,
      [dirs.cacheDir],
      'cache-v5-deps-take-2'
    );
  });

  it('reports run failures through core.setFailed', async () => {
    parseVersion.mockRejectedValue('parse failed');

    await cache.run();

    expect(setFailed).toHaveBeenCalledWith('parse failed');
  });

  it('routes validation errors through main()', async () => {
    await cache.main(async () => {
      throw new ValidationError('validation failed');
    });

    expect(setFailed).toHaveBeenCalledWith('validation failed');
    expect(info).not.toHaveBeenCalled();
    expect(warning).not.toHaveBeenCalled();
  });

  it('routes reserve-cache errors through main()', async () => {
    await cache.main(async () => {
      throw new ReserveCacheError('reserve failed');
    });

    expect(info).toHaveBeenCalledWith('reserve failed');
    expect(setFailed).not.toHaveBeenCalled();
    expect(warning).not.toHaveBeenCalled();
  });

  it('routes unexpected errors through main()', async () => {
    await cache.main(async () => {
      throw new Error('unexpected failure');
    });

    expect(warning).toHaveBeenCalledWith('unexpected failure');
    expect(setFailed).not.toHaveBeenCalled();
    expect(info).not.toHaveBeenCalled();
  });

  it('uses run() when main() is invoked without an explicit action', async () => {
    setActionInputs('5.4', 'xdebug, sodium', 'cache-v6');

    await cache.main();

    expect(exec).toHaveBeenCalledWith('bash', [
      utils.SCRIPT_PATH,
      'data',
      'xdebug, sodium',
      '5.4',
      'cache-v6',
      'false',
      'false'
    ]);
  });

  it('bootstraps only when the module is the entrypoint', async () => {
    const runAction = jest.fn() as jest.MockedFunction<() => Promise<void>>;
    runAction.mockResolvedValue(undefined);
    const actionPath = resolve(dirs.root, 'action.js');
    const otherPath = resolve(dirs.root, 'other.js');

    await cache.bootstrap(otherPath, toFileHref(actionPath), runAction);
    expect(runAction).not.toHaveBeenCalled();

    await cache.bootstrap(actionPath, toFileHref(actionPath), runAction);
    expect(runAction).toHaveBeenCalledTimes(1);
  });

  it('exposes helper functions for dependency decisions and error messages', () => {
    const actionPath = resolve(dirs.root, 'action.js');
    const otherPath = resolve(dirs.root, 'other.js');

    expect(cache.shouldHandleDependencies('8.4', 'darwin')).toBe(true);
    expect(cache.shouldHandleDependencies('5.3', 'linux')).toBe(false);
    expect(cache.shouldHandleDependencies('8.4')).toBe(
      ['darwin', 'linux'].includes(process.platform)
    );
    expect(cache.getErrorMessage(new Error('typed'))).toBe('typed');
    expect(cache.getErrorMessage('plain message')).toBe('plain message');
    expect(cache.isMainModule(actionPath, toFileHref(actionPath))).toBe(true);
    expect(cache.isMainModule(actionPath, toFileHref(otherPath))).toBe(false);
    expect(cache.isMainModule(actionPath)).toBe(false);
    expect(cache.isMainModule(undefined, toFileHref(actionPath))).toBe(false);
  });

  it('treats symlinked entrypoint paths as the main module', () => {
    const realActionPath = resolve(dirs.root, 'real-action.js');
    const symlinkActionPath = resolve(dirs.root, 'symlink-action.js');

    writeFileSync(realActionPath, '');
    expect(cache.normalizeModulePath(realActionPath)).toBe(
      realpathSync(realActionPath)
    );

    if (process.platform === 'win32') {
      return;
    }

    symlinkSync(realActionPath, symlinkActionPath, 'file');

    expect(cache.normalizeModulePath(symlinkActionPath)).toBe(
      realpathSync(realActionPath)
    );
    expect(
      cache.isMainModule(symlinkActionPath, toFileHref(realActionPath))
    ).toBe(true);
  });

  describe('subscription check', () => {
    function writeEvent(isPrivate: boolean | undefined): string {
      const eventPath = join(dirs.root, 'event.json');
      writeFileSync(
        eventPath,
        JSON.stringify(
          isPrivate === undefined ? {} : {repository: {private: isPrivate}}
        )
      );
      process.env.GITHUB_EVENT_PATH = eventPath;
      return eventPath;
    }

    it('skips the subscription API call for public repositories', async () => {
      setActionInputs('5.4', 'xdebug', 'cache-v1');
      writeEvent(false);

      await cache.run();

      expect(info).toHaveBeenCalledWith(
        '\u001b[32m\u2713 Free for public repositories\u001b[0m'
      );
      expect(axiosPost).not.toHaveBeenCalled();
      expect(exec).toHaveBeenCalled();
    });

    it('checks the subscription for private repositories', async () => {
      setActionInputs('5.4', 'xdebug', 'cache-v1');
      writeEvent(true);
      process.env.GITHUB_REPOSITORY = 'octo/private-repo';
      process.env.GITHUB_ACTION_REPOSITORY = 'step-security/cache-extensions';

      await cache.run();

      expect(axiosPost).toHaveBeenCalledTimes(1);
      expect(axiosPost).toHaveBeenCalledWith(
        'https://agent.api.stepsecurity.io/v1/github/octo/private-repo/actions/maintained-actions-subscription',
        {action: 'step-security/cache-extensions'},
        {timeout: 3000}
      );
      expect(info).not.toHaveBeenCalledWith(
        '\u001b[32m\u2713 Free for public repositories\u001b[0m'
      );
      expect(coreError).not.toHaveBeenCalled();
      expect(exec).toHaveBeenCalled();
    });

    it('checks the subscription when the event payload has no visibility', async () => {
      setActionInputs('5.4', 'xdebug', 'cache-v1');
      writeEvent(undefined);
      process.env.GITHUB_REPOSITORY = 'octo/repo';

      await cache.run();

      expect(axiosPost).toHaveBeenCalledTimes(1);
      expect(axiosPost).toHaveBeenCalledWith(
        expect.stringContaining('/octo/repo/'),
        {action: ''},
        {timeout: 3000}
      );
    });

    it('checks the subscription when there is no event file', async () => {
      setActionInputs('5.4', 'xdebug', 'cache-v1');
      process.env.GITHUB_EVENT_PATH = join(dirs.root, 'missing-event.json');
      process.env.GITHUB_REPOSITORY = 'octo/repo';

      await cache.run();

      expect(axiosPost).toHaveBeenCalledTimes(1);
    });

    it('sends the server URL for GitHub Enterprise Server', async () => {
      setActionInputs('5.4', 'xdebug', 'cache-v1');
      writeEvent(true);
      process.env.GITHUB_REPOSITORY = 'octo/repo';
      process.env.GITHUB_SERVER_URL = 'https://ghes.example.com';

      await cache.run();

      expect(axiosPost).toHaveBeenCalledWith(
        expect.any(String),
        {action: '', ghes_server: 'https://ghes.example.com'},
        {timeout: 3000}
      );
    });

    it('stops the action when a private repository has no subscription', async () => {
      setActionInputs('5.4', 'xdebug', 'cache-v1');
      writeEvent(true);
      process.env.GITHUB_REPOSITORY = 'octo/private-repo';
      axiosPost.mockRejectedValue({
        isAxiosError: true,
        response: {status: 403}
      });
      const exit = jest.spyOn(process, 'exit').mockImplementation((() => {
        throw new Error('process.exit called');
      }) as never);

      await expect(cache.run()).rejects.toThrow('process.exit called');

      expect(exit).toHaveBeenCalledWith(1);
      expect(coreError).toHaveBeenCalledTimes(2);
      expect(coreError).toHaveBeenCalledWith(
        expect.stringContaining('requires a StepSecurity subscription')
      );
      expect(coreError).toHaveBeenCalledWith(
        expect.stringContaining('Learn how to enable a subscription')
      );
      expect(exec).not.toHaveBeenCalled();
    });

    it('continues when the subscription API is unreachable', async () => {
      setActionInputs('5.4', 'xdebug', 'cache-v1');
      writeEvent(true);
      process.env.GITHUB_REPOSITORY = 'octo/private-repo';
      axiosPost.mockRejectedValue({isAxiosError: true, code: 'ECONNABORTED'});
      const exit = jest.spyOn(process, 'exit');

      await cache.run();

      expect(info).toHaveBeenCalledWith(
        'Timeout or API not reachable. Continuing to next step.'
      );
      expect(exit).not.toHaveBeenCalled();
      expect(coreError).not.toHaveBeenCalled();
      expect(exec).toHaveBeenCalled();
    });

    it('continues when the subscription check fails with a non-HTTP error', async () => {
      setActionInputs('5.4', 'xdebug', 'cache-v1');
      writeEvent(true);
      process.env.GITHUB_REPOSITORY = 'octo/private-repo';
      axiosPost.mockRejectedValue(new Error('network down'));

      await cache.run();

      expect(info).toHaveBeenCalledWith(
        'Timeout or API not reachable. Continuing to next step.'
      );
      expect(coreError).not.toHaveBeenCalled();
      expect(exec).toHaveBeenCalled();
    });
  });
});
