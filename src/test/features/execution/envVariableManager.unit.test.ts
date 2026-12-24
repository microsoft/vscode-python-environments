import * as assert from 'assert';
import fsapi from 'fs-extra';
import * as os from 'os';
import * as path from 'path';
import * as sinon from 'sinon';
import { RelativePattern, Uri } from 'vscode';
import * as workspaceApis from '../../../common/workspace.apis';
import * as envVarUtils from '../../../features/execution/envVarUtils';
import { PythonEnvVariableManager } from '../../../features/execution/envVariableManager';
import type { PythonProjectManager } from '../../../features/projectManager';

type StatResult = 'file' | 'directory' | NodeJS.ErrnoException;

function errnoError(code: string): NodeJS.ErrnoException {
    const error = new Error(code) as NodeJS.ErrnoException;
    error.code = code;
    return error;
}

function pathKey(filePath: string): string {
    const normalizedPath = path.normalize(filePath);
    return process.platform === 'win32' ? normalizedPath.toLowerCase() : normalizedPath;
}

suite('PythonEnvVariableManager.getEnvironmentVariables', () => {
    let sandbox: sinon.SinonSandbox;
    let parseEnvFileStub: sinon.SinonStub;
    let configuredEnvFile: string | undefined;
    let manager: PythonEnvVariableManager;

    const projectRoot = path.resolve('/workspace/project');
    const projectUri = Uri.file(projectRoot);
    const projectEnvFile = path.normalize(path.join(projectRoot, '.env'));
    const configuredFile = path.normalize(path.resolve('/config/custom.env'));

    function parsedPaths(): string[] {
        return parseEnvFileStub.getCalls().map((c) => pathKey((c.args[0] as Uri).fsPath));
    }

    function stubStat(results: Map<string, StatResult>): void {
        const normalizedResults = new Map([...results].map(([p, result]) => [pathKey(p), result]));
        sandbox.stub(fsapi, 'stat').callsFake((async (p: string) => {
            const result = normalizedResults.get(pathKey(p)) ?? errnoError('ENOENT');
            if (result === 'file' || result === 'directory') {
                return { isFile: () => result === 'file' } as fsapi.Stats;
            }
            throw result;
        }) as unknown as typeof fsapi.stat);
    }

    setup(() => {
        sandbox = sinon.createSandbox();
        configuredEnvFile = undefined;

        const mockWatcher = {
            onDidCreate: () => ({ dispose: () => {} }),
            onDidChange: () => ({ dispose: () => {} }),
            onDidDelete: () => ({ dispose: () => {} }),
            dispose: () => {},
        };
        sandbox.stub(workspaceApis, 'createFileSystemWatcher').returns(mockWatcher as never);
        sandbox.stub(workspaceApis, 'getWorkspaceFolder').returns(undefined);
        sandbox.stub(workspaceApis, 'getWorkspaceFolders').returns(undefined);
        sandbox.stub(workspaceApis, 'getConfiguration').returns({
            get: (key: string) => (key === 'envFile' ? configuredEnvFile : undefined),
        } as never);

        parseEnvFileStub = sandbox.stub(envVarUtils, 'parseEnvFile');
        parseEnvFileStub.callsFake(async (uri: Uri) => {
            if (pathKey(uri.fsPath) === pathKey(projectEnvFile)) {
                return { PROJECT_VAR: 'project', SHARED: 'from-project' };
            }
            return { CONFIG_VAR: 'config', SHARED: 'from-config' };
        });

        const pm = {
            get: () => ({ name: 'project', uri: projectUri }),
        } as unknown as PythonProjectManager;
        manager = new PythonEnvVariableManager(pm);
    });

    teardown(() => {
        manager.dispose();
        sandbox.restore();
    });

    test('project .env directory with missing configured file does not throw and leaves base unchanged', async () => {
        configuredEnvFile = configuredFile;
        stubStat(new Map<string, StatResult>([[projectEnvFile, 'directory']]));
        const base = { BASE: 'base' };

        const env = await manager.getEnvironmentVariables(projectUri, undefined, base);

        assert.deepStrictEqual(env, { BASE: 'base' });
        assert.deepStrictEqual(parsedPaths(), []);
    });

    test('configured env file that is a directory is skipped while project .env still loads', async () => {
        configuredEnvFile = configuredFile;
        stubStat(
            new Map<string, StatResult>([
                [configuredFile, 'directory'],
                [projectEnvFile, 'file'],
            ]),
        );

        const env = await manager.getEnvironmentVariables(projectUri, undefined, { BASE: 'base' });

        assert.deepStrictEqual(parsedPaths(), [pathKey(projectEnvFile)]);
        assert.strictEqual(env.PROJECT_VAR, 'project');
        assert.strictEqual(env.CONFIG_VAR, undefined);
    });

    test('valid configured file is loaded when project .env is a directory', async () => {
        configuredEnvFile = configuredFile;
        stubStat(
            new Map<string, StatResult>([
                [configuredFile, 'file'],
                [projectEnvFile, 'directory'],
            ]),
        );

        const env = await manager.getEnvironmentVariables(projectUri, undefined, { BASE: 'base' });

        assert.deepStrictEqual(parsedPaths(), [pathKey(configuredFile)]);
        assert.strictEqual(env.CONFIG_VAR, 'config');
        assert.strictEqual(env.SHARED, 'from-config');
    });

    test('when both are regular files, configured file is applied before project .env', async () => {
        configuredEnvFile = configuredFile;
        stubStat(
            new Map<string, StatResult>([
                [configuredFile, 'file'],
                [projectEnvFile, 'file'],
            ]),
        );

        const env = await manager.getEnvironmentVariables(projectUri, undefined, { BASE: 'base' });

        assert.deepStrictEqual(parsedPaths(), [pathKey(configuredFile), pathKey(projectEnvFile)]);
        assert.strictEqual(env.SHARED, 'from-project');
        assert.strictEqual(env.PROJECT_VAR, 'project');
    });

    test('missing paths and ENOTDIR are skipped without parsing', async () => {
        configuredEnvFile = configuredFile;
        stubStat(new Map<string, StatResult>([[configuredFile, errnoError('ENOTDIR')]]));
        const base = { BASE: 'base' };

        const env = await manager.getEnvironmentVariables(projectUri, undefined, base);

        assert.deepStrictEqual(env, { BASE: 'base' });
        assert.deepStrictEqual(parsedPaths(), []);
    });

    test('unexpected stat errors such as EACCES are propagated', async () => {
        stubStat(new Map<string, StatResult>([[projectEnvFile, errnoError('EACCES')]]));

        await assert.rejects(
            manager.getEnvironmentVariables(projectUri, undefined, { BASE: 'base' }),
            (err: NodeJS.ErrnoException) => err.code === 'EACCES',
        );
        assert.deepStrictEqual(parsedPaths(), []);
    });

    suite('symlinks', () => {
        let tmpDir: string;

        setup(async () => {
            tmpDir = await fsapi.mkdtemp(path.join(os.tmpdir(), 'envvarmgr-'));
        });

        teardown(async () => {
            await fsapi.remove(tmpDir);
        });

        async function trySymlink(target: string, link: string, type: 'file' | 'dir'): Promise<boolean> {
            try {
                await fsapi.symlink(target, link, type);
                return true;
            } catch {
                return false;
            }
        }

        test('symlink to a regular file is accepted', async function () {
            const target = path.join(tmpDir, 'real.env');
            const link = path.join(tmpDir, 'link.env');
            await fsapi.writeFile(target, 'CONFIG_VAR=config\n');
            if (!(await trySymlink(target, link, 'file'))) {
                this.skip();
            }
            configuredEnvFile = link;

            const env = await manager.getEnvironmentVariables(projectUri, undefined, { BASE: 'base' });

            assert.deepStrictEqual(parsedPaths(), [pathKey(link)]);
            assert.strictEqual(env.CONFIG_VAR, 'config');
        });

        test('symlink to a directory is skipped', async function () {
            const target = path.join(tmpDir, 'realdir');
            const link = path.join(tmpDir, 'linkdir');
            await fsapi.mkdir(target);
            if (!(await trySymlink(target, link, 'dir'))) {
                this.skip();
            }
            configuredEnvFile = link;

            const env = await manager.getEnvironmentVariables(projectUri, undefined, { BASE: 'base' });

            assert.deepStrictEqual(env, { BASE: 'base' });
            assert.deepStrictEqual(parsedPaths(), []);
        });
    });

    test('falls back to workspace folder .env when pm.get(uri) is undefined', async () => {
        (workspaceApis.getWorkspaceFolder as sinon.SinonStub).returns({
            uri: projectUri,
            name: 'project',
            index: 0,
        });
        const unregisteredPm = {
            get: () => undefined,
        } as unknown as PythonProjectManager;
        const localMgr = new PythonEnvVariableManager(unregisteredPm);
        stubStat(new Map<string, StatResult>([[projectEnvFile, 'file']]));

        try {
            const env = await localMgr.getEnvironmentVariables(projectUri, undefined, { BASE: 'base' });
            assert.deepStrictEqual(parsedPaths(), [pathKey(projectEnvFile)]);
            assert.strictEqual(env.PROJECT_VAR, 'project');
        } finally {
            localMgr.dispose();
        }
    });

    test('watches custom python.envFile paths and emits change events', () => {
        let customChangeListener: ((uri: Uri) => void) | undefined;
        (workspaceApis.getWorkspaceFolders as sinon.SinonStub).returns([
            { uri: projectUri, name: 'project', index: 0 },
        ]);
        configuredEnvFile = '.env.local';
        const watcherStub = workspaceApis.createFileSystemWatcher as sinon.SinonStub;
        watcherStub.callsFake((pattern: unknown) => {
            if (typeof pattern === 'string') {
                return {
                    onDidCreate: () => ({ dispose: () => {} }),
                    onDidChange: () => ({ dispose: () => {} }),
                    onDidDelete: () => ({ dispose: () => {} }),
                    dispose: () => {},
                };
            }
            return {
                onDidCreate: () => ({ dispose: () => {} }),
                onDidChange: (cb: (uri: Uri) => void) => {
                    customChangeListener = cb;
                    return { dispose: () => {} };
                },
                onDidDelete: () => ({ dispose: () => {} }),
                dispose: () => {},
            };
        });

        const localMgr = new PythonEnvVariableManager({ get: () => undefined } as unknown as PythonProjectManager);
        const events: Uri[] = [];
        const sub = localMgr.onDidChangeEnvironmentVariables((e) => {
            if (e.uri) {
                events.push(e.uri);
            }
        });
        try {
            assert.ok(customChangeListener, 'Should watch non-.env configured file');
            const changedUri = Uri.file(path.join(projectRoot, '.env.local'));
            customChangeListener!(changedUri);
            assert.strictEqual(events.length, 1);
            assert.strictEqual(events[0].fsPath, changedUri.fsPath);
        } finally {
            sub.dispose();
            localMgr.dispose();
        }
    });

    test('escapes glob metacharacters in custom python.envFile watcher pattern', () => {
        const patterns: RelativePattern[] = [];
        (workspaceApis.getWorkspaceFolders as sinon.SinonStub).returns([
            { uri: projectUri, name: 'project', index: 0 },
        ]);
        const watcherStub = workspaceApis.createFileSystemWatcher as sinon.SinonStub;
        watcherStub.callsFake((pattern: unknown) => {
            if (typeof pattern !== 'string') {
                patterns.push(pattern as RelativePattern);
            }
            return {
                onDidCreate: () => ({ dispose: () => {} }),
                onDidChange: () => ({ dispose: () => {} }),
                onDidDelete: () => ({ dispose: () => {} }),
                dispose: () => {},
            };
        });

        for (const [input, expectedPattern] of [
            ['settings.[dev].env', 'settings.[[]dev[]].env'],
            ['test*?.{a,b}.env', 'test[*][?].[{]a,b[}].env'],
        ]) {
            configuredEnvFile = input;
            const localMgr = new PythonEnvVariableManager({ get: () => undefined } as unknown as PythonProjectManager);
            localMgr.dispose();
            const lastPattern = patterns[patterns.length - 1];
            assert.ok(lastPattern, `Expected RelativePattern for ${input}`);
            assert.strictEqual(lastPattern.pattern, expectedPattern);
        }
    });
});
