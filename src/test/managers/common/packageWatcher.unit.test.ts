// Copyright (c) Microsoft Corporation. All rights reserved.
// Licensed under the MIT License.

import * as assert from 'assert';
import { promises as fs } from 'fs';
import * as os from 'os';
import path from 'path';
import * as sinon from 'sinon';
import { CancellationError, Disposable, EventEmitter, LogOutputChannel, RelativePattern, Terminal, Uri } from 'vscode';
import {
    DidChangeEnvironmentEventArgs,
    PackageManager,
    PythonEnvironment,
    PythonEnvironmentId,
    PythonProject,
} from '../../../api';
import * as windowApis from '../../../common/window.apis';
import * as workspaceFsApis from '../../../common/workspace.fs.apis';
import * as workspaceApis from '../../../common/workspace.apis';
import type { EnvironmentManagers } from '../../../features/envManagers';
import { InternalPackageManager } from '../../../managers/common/registeredManagers';
import {
    PackageWatcherTerminalActivation,
    registerPackageWatchers as registerPackageWatchersCore,
    watchPackageChangesForEnvironment as watchPackageChangesForEnvironmentCore,
    withPackageWatchersPaused,
} from '../../../managers/common/packageWatcher';

interface Deferred<T> {
    promise: Promise<T>;
    resolve: (value: T) => void;
    reject: (reason?: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
    let resolve!: (value: T) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, resolve, reject };
}

async function assertNoUnhandledRejections(operation: () => Promise<void>): Promise<void> {
    const unhandled: unknown[] = [];
    const onUnhandledRejection = (reason: unknown) => {
        unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandledRejection);
    try {
        await operation();
        await Promise.resolve();
        assert.deepStrictEqual(unhandled, [], 'Expected no unhandled promise rejections');
    } finally {
        process.off('unhandledRejection', onUnhandledRejection);
    }
}

suite('Package Watcher', () => {
    let sandbox: sinon.SinonSandbox;
    let createFileSystemWatcherStub: sinon.SinonStub;
    let pathExistsStub: sinon.SinonStub;
    let mockLogOutputChannel: Partial<LogOutputChannel>;
    let terminalActivationChanges: EventEmitter<{
        terminal: Terminal;
        environment: PythonEnvironment;
        activated: boolean;
    }>;
    let mockTerminalActivation: PackageWatcherTerminalActivation;
    let registrations: Disposable[];
    let testDisposables: Disposable[];

    function registerPackageWatchers(...args: Parameters<typeof registerPackageWatchersCore>): Disposable {
        const disposable = registerPackageWatchersCore(...args);
        registrations.push(disposable);
        return disposable;
    }

    function watchPackageChangesForEnvironment(
        ...args: Parameters<typeof watchPackageChangesForEnvironmentCore>
    ): Disposable {
        const disposable = watchPackageChangesForEnvironmentCore(...args);
        testDisposables.push(disposable);
        return disposable;
    }

    setup(() => {
        sandbox = sinon.createSandbox();
        registrations = [];
        testDisposables = [];
        mockLogOutputChannel = {
            error: sandbox.stub(),
            warn: sandbox.stub(),
            info: sandbox.stub(),
            debug: sandbox.stub(),
        };
        createFileSystemWatcherStub = sandbox.stub(workspaceApis, 'createFileSystemWatcher');
        pathExistsStub = sandbox.stub(workspaceFsApis, 'pathExists').resolves(true);
        sandbox.stub(workspaceApis, 'getConfiguration').returns({
            get: (_key: string, defaultValue?: unknown) => defaultValue ?? true,
        } as ReturnType<typeof workspaceApis.getConfiguration>);
        sandbox.stub(workspaceApis, 'onDidChangeConfiguration').returns(new Disposable(() => undefined));
        sandbox.stub(windowApis, 'onDidCloseTerminal').returns(new Disposable(() => undefined));
        terminalActivationChanges = new EventEmitter();
        mockTerminalActivation = {
            onDidChangeTerminalActivationState: terminalActivationChanges.event,
        };
    });

    teardown(() => {
        registrations.forEach((registration) => registration.dispose());
        testDisposables.forEach((disposable) => disposable.dispose());
        terminalActivationChanges.dispose();
        sandbox.restore();
    });

    function createMockEnvironment(overrides?: Partial<PythonEnvironment>): PythonEnvironment {
        const envId: PythonEnvironmentId = {
            id: 'test-env-id',
            managerId: 'test-manager',
            ...overrides?.envId,
        };

        return {
            envId,
            name: 'test-env',
            displayName: 'Test Environment',
            displayPath: '/path/to/env',
            environmentPath: Uri.file('/path/to/env'),
            version: '3.11.0',
            sysPrefix: '/path/to/env',
            execInfo: {
                run: { executable: '/path/to/env/bin/python' },
            },
            ...overrides,
        } as unknown as PythonEnvironment;
    }

    function createMockWatcher() {
        const onDidCreateEmitter = new EventEmitter<Uri>();
        const onDidDeleteEmitter = new EventEmitter<Uri>();
        const onDidChangeEmitter = new EventEmitter<Uri>();
        testDisposables.push(onDidCreateEmitter, onDidDeleteEmitter, onDidChangeEmitter);

        return {
            onDidCreate: onDidCreateEmitter.event,
            onDidDelete: onDidDeleteEmitter.event,
            onDidChange: onDidChangeEmitter.event,
            dispose: sandbox.stub(),
            _createEmitter: onDidCreateEmitter,
            _deleteEmitter: onDidDeleteEmitter,
            _changeEmitter: onDidChangeEmitter,
        };
    }

    function createMockPackageManager(): Partial<PackageManager> {
        return {
            refresh: sandbox.stub().resolves([]),
        };
    }

    suite('runtime installation coordination', () => {
        let changes: EventEmitter<DidChangeEnvironmentEventArgs>;
        let environment: PythonEnvironment;
        let root: string;

        setup(async () => {
            root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'pim-watcher-unit-')));
            await Promise.all(['pim-runtime', 'other-runtime', 'replacement-runtime']
                .map((directory) => fs.mkdir(path.join(root, directory))));
            changes = new EventEmitter<DidChangeEnvironmentEventArgs>();
            environment = createMockEnvironment({ sysPrefix: path.join(root, 'pim-runtime') });
            createFileSystemWatcherStub.callsFake(() => createMockWatcher());
            const packageManager = new InternalPackageManager('pip', createMockPackageManager() as PackageManager);
            const managers = {
                onDidChangeActiveEnvironment: changes.event,
                getPackageManager: sandbox.stub().returns(packageManager),
            } as unknown as EnvironmentManagers;
            registerPackageWatchers(managers, mockTerminalActivation, mockLogOutputChannel as LogOutputChannel);
        });

        teardown(async () => {
            changes.dispose();
            await fs.rm(root, { recursive: true, force: true });
        });

        test('releases the shared runtime watcher before installation and restores it once', async () => {
            const terminal = { name: 'active-runtime' } as Terminal;
            changes.fire({ uri: undefined, new: environment, old: undefined });
            terminalActivationChanges.fire({ terminal, environment, activated: true });
            const watcher = createFileSystemWatcherStub.firstCall.returnValue;

            await withPackageWatchersPaused(environment.sysPrefix, async () => {
                sinon.assert.calledOnce(watcher.dispose);
                assert.strictEqual(createFileSystemWatcherStub.callCount, 1);
            });

            assert.strictEqual(createFileSystemWatcherStub.callCount, 2, 'Shared consumers must restore one watcher');
        });

        for (const error of [new Error('install failed'), new CancellationError()]) {
            test(`restores runtime watchers after ${error instanceof CancellationError ? 'cancellation' : 'failure'}`, async () => {
                changes.fire({ uri: undefined, new: environment, old: undefined });

                await assert.rejects(withPackageWatchersPaused(environment.sysPrefix, async () => { throw error; }));

                assert.strictEqual(createFileSystemWatcherStub.callCount, 2);
                sinon.assert.calledOnce(createFileSystemWatcherStub.firstCall.returnValue.dispose);
            });
        }

        test('does not resume until every nested installation operation has finished', async () => {
            changes.fire({ uri: undefined, new: environment, old: undefined });

            await withPackageWatchersPaused(environment.sysPrefix, async () => {
                await withPackageWatchersPaused(environment.sysPrefix, async () => {
                    assert.strictEqual(createFileSystemWatcherStub.callCount, 1);
                });
                assert.strictEqual(createFileSystemWatcherStub.callCount, 1);
            });

            assert.strictEqual(createFileSystemWatcherStub.callCount, 2);
        });

        test('keeps watching an unrelated runtime without broadening watch roots', async () => {
            const other = createMockEnvironment({
                envId: { id: 'other', managerId: 'test-manager' },
                sysPrefix: path.join(root, 'other-runtime'),
            });
            changes.fire({ uri: undefined, new: environment, old: undefined });
            changes.fire({ uri: Uri.file(path.resolve('project')), new: other, old: undefined });
            const unrelatedWatcher = createFileSystemWatcherStub.secondCall.returnValue;

            await withPackageWatchersPaused(environment.sysPrefix, async () => {
                sinon.assert.notCalled(unrelatedWatcher.dispose);
            });

            sinon.assert.notCalled(unrelatedWatcher.dispose);
            assert.strictEqual(createFileSystemWatcherStub.callCount, 3);
        });

        test('does not resurrect an old selection changed during installation', async () => {
            const replacement = createMockEnvironment({
                envId: { id: 'replacement', managerId: 'test-manager' },
                sysPrefix: path.join(root, 'replacement-runtime'),
            });
            changes.fire({ uri: undefined, new: environment, old: undefined });

            await withPackageWatchersPaused(environment.sysPrefix, async () => {
                changes.fire({ uri: undefined, new: replacement, old: environment });
            });

            assert.strictEqual(createFileSystemWatcherStub.callCount, 2);
        });

        test('defers watchers for a runtime selected while installation is already in progress', async () => {
            await withPackageWatchersPaused(environment.sysPrefix, async () => {
                changes.fire({ uri: undefined, new: environment, old: undefined });
                sinon.assert.notCalled(createFileSystemWatcherStub);
            });

            sinon.assert.calledOnce(createFileSystemWatcherStub);
        });

        test('does not restore a terminal watcher after it is deactivated during installation', async () => {
            const terminal = { name: 'active-runtime' } as Terminal;
            terminalActivationChanges.fire({ terminal, environment, activated: true });

            await withPackageWatchersPaused(environment.sysPrefix, async () => {
                terminalActivationChanges.fire({ terminal, environment, activated: false });
            });

            sinon.assert.calledOnce(createFileSystemWatcherStub);
        });

        test('releases a watcher whose prefix has a trailing separator before mutation begins', async () => {
            const selected = { ...environment, sysPrefix: environment.sysPrefix + path.sep };
            changes.fire({ uri: undefined, new: selected, old: undefined });
            const watcher = createFileSystemWatcherStub.firstCall.returnValue;

            await withPackageWatchersPaused(environment.sysPrefix, async () => {
                sinon.assert.calledOnce(watcher.dispose);
            });

            assert.strictEqual(createFileSystemWatcherStub.callCount, 2);
        });

        test('releases a junction or symlink-spelled watcher before mutating its physical runtime', async () => {
            const alias = path.join(root, 'runtime-alias');
            await fs.symlink(environment.sysPrefix, alias, process.platform === 'win32' ? 'junction' : 'dir');
            const selected = { ...environment, sysPrefix: alias };
            changes.fire({ uri: undefined, new: selected, old: undefined });
            const watcher = createFileSystemWatcherStub.firstCall.returnValue;

            await withPackageWatchersPaused(environment.sysPrefix, async () => {
                sinon.assert.calledOnce(watcher.dispose);
            });

            assert.strictEqual(createFileSystemWatcherStub.callCount, 2);
        });

        test('uses the native physical identity for an alternate short-path spelling', async () => {
            const shortPrefix = path.join(root, 'PYTHON~1');
            const realpath = sandbox.stub(fs, 'realpath').callThrough();
            realpath.withArgs(shortPrefix).resolves(environment.sysPrefix);
            changes.fire({ uri: undefined, new: { ...environment, sysPrefix: shortPrefix }, old: undefined });
            const watcher = createFileSystemWatcherStub.firstCall.returnValue;

            await withPackageWatchersPaused(environment.sysPrefix, async () => {
                sinon.assert.calledOnce(watcher.dispose);
            });

            sinon.assert.calledWithExactly(realpath, shortPrefix);
        });

        test('bounds an unreadable prefix lookup and pauses its watcher conservatively', async () => {
            sandbox.stub(fs, 'realpath').returns(new Promise<string>(() => undefined));
            const clock = sandbox.useFakeTimers();
            changes.fire({ uri: undefined, new: environment, old: undefined });
            const watcher = createFileSystemWatcherStub.firstCall.returnValue;
            let started = false;
            const installation = withPackageWatchersPaused(environment.sysPrefix, async () => {
                started = true;
                sinon.assert.calledOnce(watcher.dispose);
            });
            assert.strictEqual(started, false);

            await clock.tickAsync(1000);
            await installation;

            assert.strictEqual(started, true);
            sinon.assert.calledOnce(mockLogOutputChannel.warn as sinon.SinonStub);
            assert.strictEqual(createFileSystemWatcherStub.callCount, 2);
        });

        test('does not recreate watchers after the registration is disposed during installation', async () => {
            changes.fire({ uri: undefined, new: environment, old: undefined });

            await withPackageWatchersPaused(environment.sysPrefix, async () => {
                registrations[0].dispose();
            });

            sinon.assert.calledOnce(createFileSystemWatcherStub);
        });
    });

    suite('watchPackageChangesForEnvironment', () => {
        test('should create file system watchers for watch targets', () => {
            const mockWatcher = createMockWatcher();
            createFileSystemWatcherStub.returns(mockWatcher);

            const env = createMockEnvironment();
            const packageManager = createMockPackageManager();

            watchPackageChangesForEnvironment(
                env,
                packageManager as PackageManager,
                mockLogOutputChannel as LogOutputChannel,
            );

            // Default should create watcher for site-packages metadata.
            assert.strictEqual(createFileSystemWatcherStub.callCount, 1, 'Should create 1 watcher (site-packages)');
            assert.deepStrictEqual(
                createFileSystemWatcherStub.firstCall.args.slice(1),
                [false, false, false],
                'Should listen for create, change, and delete events',
            );
        });

        test('should create correct watch patterns on Windows', () => {
            const mockWatcher = createMockWatcher();
            createFileSystemWatcherStub.returns(mockWatcher);

            const originalPlatform = process.platform;
            Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });

            try {
                const env = createMockEnvironment({ sysPrefix: 'C:\\Users\\test\\env' });
                const packageManager = createMockPackageManager();

                watchPackageChangesForEnvironment(
                    env,
                    packageManager as PackageManager,
                    mockLogOutputChannel as LogOutputChannel,
                );

                const firstCall = createFileSystemWatcherStub.getCall(0);
                const pattern = firstCall.args[0] as RelativePattern;

                assert.ok(pattern.baseUri.fsPath.includes('Lib'), 'Should use Lib for Windows');
                assert.strictEqual(
                    pattern.pattern,
                    'site-packages/{*.dist-info,*.dist-info/**}',
                    'Should watch .dist-info directories and their contents',
                );
            } finally {
                Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true });
            }
        });

        test('should create correct watch patterns on POSIX', () => {
            const mockWatcher = createMockWatcher();
            createFileSystemWatcherStub.returns(mockWatcher);

            const originalPlatform = process.platform;
            Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });

            try {
                const env = createMockEnvironment({ sysPrefix: '/home/test/env' });
                const packageManager = createMockPackageManager();

                watchPackageChangesForEnvironment(
                    env,
                    packageManager as PackageManager,
                    mockLogOutputChannel as LogOutputChannel,
                );

                const firstCall = createFileSystemWatcherStub.getCall(0);
                const pattern = firstCall.args[0] as RelativePattern;

                assert.ok(pattern.baseUri.fsPath.includes('lib'), 'Should use lib for POSIX');
                assert.strictEqual(
                    pattern.pattern,
                    'python*/site-packages/{*.dist-info,*.dist-info/**}',
                    'Should watch .dist-info directories and their contents with python* glob',
                );
            } finally {
                Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true });
            }
        });

        test('should append package-manager-provided watch targets to defaults', () => {
            const mockWatcher = createMockWatcher();
            createFileSystemWatcherStub.returns(mockWatcher);

            const env = createMockEnvironment({ sysPrefix: '/path/to/env' });
            const packageManager = createMockPackageManager();
            (packageManager as PackageManager).getPackageWatchTargets = () => [
                new RelativePattern('/path/to/env/conda-meta', '**/*.json'),
            ];

            watchPackageChangesForEnvironment(
                env,
                packageManager as PackageManager,
                mockLogOutputChannel as LogOutputChannel,
            );

            assert.strictEqual(createFileSystemWatcherStub.callCount, 2, 'Should watch default and custom targets');

            const firstCall = createFileSystemWatcherStub.getCall(0);
            const firstPattern = firstCall.args[0] as RelativePattern;
            const secondCall = createFileSystemWatcherStub.getCall(1);
            const secondPattern = secondCall.args[0] as RelativePattern;

            assert.ok(
                firstPattern.pattern.endsWith('site-packages/{*.dist-info,*.dist-info/**}'),
                'Should keep default site-packages watcher',
            );
            assert.ok(secondPattern.baseUri.fsPath.includes('conda-meta'), 'Should append conda-meta target');
            assert.strictEqual(secondPattern.pattern, '**/*.json', 'Should watch JSON files in conda-meta');
        });

        test('should call packageManager.refresh on file create', async () => {
            const clock = sandbox.useFakeTimers();
            const mockWatcher = createMockWatcher();
            createFileSystemWatcherStub.returns(mockWatcher);

            const env = createMockEnvironment();
            const packageManager = createMockPackageManager();

            watchPackageChangesForEnvironment(
                env,
                packageManager as PackageManager,
                mockLogOutputChannel as LogOutputChannel,
            );

            // Fire a create event and advance past debounce
            mockWatcher._createEmitter.fire(Uri.file('/path/to/pkg.dist-info'));
            clock.tick(600);
            await clock.tickAsync(0);

            assert.strictEqual(
                (packageManager.refresh as sinon.SinonStub).callCount,
                1,
                'Should call refresh on file create',
            );

            clock.restore();
        });

        test('should call packageManager.refresh on file change', async () => {
            const clock = sandbox.useFakeTimers();
            const mockWatcher = createMockWatcher();
            createFileSystemWatcherStub.returns(mockWatcher);

            const env = createMockEnvironment();
            const packageManager = createMockPackageManager();

            watchPackageChangesForEnvironment(
                env,
                packageManager as PackageManager,
                mockLogOutputChannel as LogOutputChannel,
            );

            mockWatcher._changeEmitter.fire(Uri.file('/path/to/pkg.dist-info/METADATA'));
            clock.tick(600);
            await clock.tickAsync(0);

            assert.strictEqual(
                (packageManager.refresh as sinon.SinonStub).callCount,
                1,
                'Should call refresh on file change',
            );

            clock.restore();
        });

        test('should call packageManager.refresh on file delete', async () => {
            const clock = sandbox.useFakeTimers();
            const mockWatcher = createMockWatcher();
            createFileSystemWatcherStub.returns(mockWatcher);

            const env = createMockEnvironment();
            const packageManager = createMockPackageManager();

            watchPackageChangesForEnvironment(
                env,
                packageManager as PackageManager,
                mockLogOutputChannel as LogOutputChannel,
            );

            // Fire a delete event and advance past debounce
            mockWatcher._deleteEmitter.fire(Uri.file('/path/to/pkg.dist-info/METADATA'));
            clock.tick(600);
            await clock.tickAsync(0);

            assert.strictEqual(
                (packageManager.refresh as sinon.SinonStub).callCount,
                1,
                'Should call refresh on file delete',
            );

            clock.restore();
        });

        test('should not refresh packages when the environment executable was deleted', async () => {
            const clock = sandbox.useFakeTimers();
            const mockWatcher = createMockWatcher();
            createFileSystemWatcherStub.returns(mockWatcher);
            (workspaceFsApis.pathExists as sinon.SinonStub).resolves(false);

            const env = createMockEnvironment();
            const packageManager = createMockPackageManager();

            watchPackageChangesForEnvironment(
                env,
                packageManager as PackageManager,
                mockLogOutputChannel as LogOutputChannel,
            );

            mockWatcher._deleteEmitter.fire(Uri.file('/path/to/pkg.dist-info/METADATA'));
            await clock.tickAsync(600);

            assert.strictEqual(
                (packageManager.refresh as sinon.SinonStub).callCount,
                0,
                'Should not refresh packages for a deleted environment',
            );

            clock.restore();
        });

        test('should refresh packages when a deleted environment executable reappears', async () => {
            const clock = sandbox.useFakeTimers();
            const mockWatcher = createMockWatcher();
            createFileSystemWatcherStub.returns(mockWatcher);
            (workspaceFsApis.pathExists as sinon.SinonStub).onFirstCall().resolves(false).resolves(true);

            const env = createMockEnvironment();
            const packageManager = createMockPackageManager();

            watchPackageChangesForEnvironment(
                env,
                packageManager as PackageManager,
                mockLogOutputChannel as LogOutputChannel,
            );

            mockWatcher._deleteEmitter.fire(Uri.file('/path/to/pkg.dist-info/METADATA'));
            await clock.tickAsync(1_200);

            assert.strictEqual(
                (packageManager.refresh as sinon.SinonStub).callCount,
                1,
                'Should refresh packages after the environment is recreated',
            );

            clock.restore();
        });

        test('should debounce multiple rapid file events', async () => {
            const clock = sandbox.useFakeTimers();
            try {
                const defaultWatcher = createMockWatcher();
                const customWatcher = createMockWatcher();
                createFileSystemWatcherStub.onFirstCall().returns(defaultWatcher);
                createFileSystemWatcherStub.onSecondCall().returns(customWatcher);

                const env = createMockEnvironment({ sysPrefix: path.resolve('debounce-env') });
                const packageManager = createMockPackageManager();
                (packageManager as PackageManager).getPackageWatchTargets = () => [
                    new RelativePattern(path.join(env.sysPrefix, 'conda-meta'), '**/*.json'),
                ];

                watchPackageChangesForEnvironment(
                    env,
                    packageManager as PackageManager,
                    mockLogOutputChannel as LogOutputChannel,
                );

                defaultWatcher._createEmitter.fire(Uri.file(path.join(env.sysPrefix, 'pkg.dist-info')));
                await clock.tickAsync(200);
                customWatcher._changeEmitter.fire(Uri.file(path.join(env.sysPrefix, 'conda-meta', 'pkg.json')));
                await clock.tickAsync(200);
                defaultWatcher._deleteEmitter.fire(Uri.file(path.join(env.sysPrefix, 'pkg.dist-info', 'METADATA')));

                await clock.tickAsync(499);
                assert.strictEqual(
                    (packageManager.refresh as sinon.SinonStub).callCount,
                    0,
                    'Should not refresh before 500ms has elapsed after the final event',
                );

                await clock.tickAsync(1);
                assert.strictEqual(
                    (packageManager.refresh as sinon.SinonStub).callCount,
                    1,
                    'Should refresh exactly once after the 500ms debounce window',
                );

                customWatcher._changeEmitter.fire(Uri.file(path.join(env.sysPrefix, 'conda-meta', 'pkg2.json')));
                await clock.tickAsync(499);
                assert.strictEqual((packageManager.refresh as sinon.SinonStub).callCount, 1);

                await clock.tickAsync(1);
                assert.strictEqual(
                    (packageManager.refresh as sinon.SinonStub).callCount,
                    2,
                    'Should trigger a second refresh for a subsequent burst',
                );
            } finally {
                clock.restore();
            }
        });

        test('should fall back to absolute sysPrefix when executable is empty', async () => {
            const clock = sandbox.useFakeTimers();
            try {
                const mockWatcher = createMockWatcher();
                createFileSystemWatcherStub.returns(mockWatcher);

                const sysPrefix = path.resolve('empty-executable-env');
                const env = createMockEnvironment({
                    sysPrefix,
                    execInfo: { run: { executable: '' } },
                });
                const packageManager = createMockPackageManager();
                const uriFileSpy = sandbox.spy(Uri, 'file');

                watchPackageChangesForEnvironment(
                    env,
                    packageManager as PackageManager,
                    mockLogOutputChannel as LogOutputChannel,
                );

                mockWatcher._changeEmitter.fire(Uri.file(path.join(sysPrefix, 'pkg.dist-info')));
                await clock.tickAsync(500);

                assert.strictEqual(pathExistsStub.callCount, 1);
                assert.strictEqual(
                    (pathExistsStub.firstCall.args[0] as Uri).fsPath,
                    Uri.file(sysPrefix).fsPath,
                    'Should check sysPrefix when executable is empty',
                );
                assert.ok(!uriFileSpy.calledWith(''), 'Should never pass an empty string to Uri.file');
                sinon.assert.calledOnceWithExactly(packageManager.refresh as sinon.SinonStub, env);
            } finally {
                clock.restore();
            }
        });

        test('should fall back to absolute sysPrefix when executable is a bare command', async () => {
            const clock = sandbox.useFakeTimers();
            try {
                const mockWatcher = createMockWatcher();
                createFileSystemWatcherStub.returns(mockWatcher);

                const sysPrefix = path.resolve('conda-env');
                const env = createMockEnvironment({
                    sysPrefix,
                    execInfo: { run: { executable: 'conda' } },
                });
                const packageManager = createMockPackageManager();
                const uriFileSpy = sandbox.spy(Uri, 'file');

                watchPackageChangesForEnvironment(
                    env,
                    packageManager as PackageManager,
                    mockLogOutputChannel as LogOutputChannel,
                );

                mockWatcher._changeEmitter.fire(Uri.file(path.join(sysPrefix, 'conda-meta', 'pkg.json')));
                await clock.tickAsync(500);

                assert.strictEqual(pathExistsStub.callCount, 1);
                assert.strictEqual(
                    (pathExistsStub.firstCall.args[0] as Uri).fsPath,
                    Uri.file(sysPrefix).fsPath,
                    'Should check sysPrefix when executable is a bare command',
                );
                assert.ok(!uriFileSpy.calledWith('conda'), 'Should never pass a bare command to Uri.file');
                sinon.assert.calledOnceWithExactly(packageManager.refresh as sinon.SinonStub, env);
            } finally {
                clock.restore();
            }
        });

        test('should retry missing sysPrefix up to 60 times and reset retries on reappearance', async () => {
            const clock = sandbox.useFakeTimers();
            try {
                const mockWatcher = createMockWatcher();
                createFileSystemWatcherStub.returns(mockWatcher);

                const sysPrefix = path.resolve('transient-sysprefix-env');
                const env = createMockEnvironment({
                    sysPrefix,
                    execInfo: { run: { executable: 'conda' } },
                });
                const packageManager = createMockPackageManager();

                pathExistsStub.resolves(false);
                pathExistsStub.onCall(3).resolves(true);

                watchPackageChangesForEnvironment(
                    env,
                    packageManager as PackageManager,
                    mockLogOutputChannel as LogOutputChannel,
                );

                mockWatcher._deleteEmitter.fire(Uri.file(path.join(sysPrefix, 'conda-meta', 'pkg.json')));
                await clock.tickAsync(2_000);

                assert.strictEqual(pathExistsStub.callCount, 4);
                assert.strictEqual(
                    (pathExistsStub.firstCall.args[0] as Uri).fsPath,
                    Uri.file(sysPrefix).fsPath,
                );
                assert.strictEqual((packageManager.refresh as sinon.SinonStub).callCount, 1);

                // Disappear again and verify retry counter reset to allow a full 60 retries after initial check.
                mockWatcher._deleteEmitter.fire(Uri.file(path.join(sysPrefix, 'conda-meta', 'pkg2.json')));
                await clock.tickAsync(35_000);

                assert.strictEqual(
                    pathExistsStub.callCount,
                    4 + 61,
                    'Should perform 1 initial check plus 60 retries after reappearance reset',
                );
                await clock.tickAsync(10_000);
                assert.strictEqual(pathExistsStub.callCount, 65, 'Should stop retrying after 60 retries');
                assert.strictEqual((packageManager.refresh as sinon.SinonStub).callCount, 1);
            } finally {
                clock.restore();
            }
        });

        test('should stop retrying after 60 retries when an absolute executable stays missing and refresh on later reappearance', async () => {
            const clock = sandbox.useFakeTimers();
            try {
                const mockWatcher = createMockWatcher();
                createFileSystemWatcherStub.returns(mockWatcher);
                pathExistsStub.resolves(false);

                const sysPrefix = path.resolve('missing-exec-env');
                const executable = path.join(sysPrefix, 'bin', 'python');
                const env = createMockEnvironment({
                    sysPrefix,
                    execInfo: { run: { executable } },
                });
                const packageManager = createMockPackageManager();

                watchPackageChangesForEnvironment(
                    env,
                    packageManager as PackageManager,
                    mockLogOutputChannel as LogOutputChannel,
                );

                mockWatcher._deleteEmitter.fire(Uri.file(path.join(sysPrefix, 'pkg.dist-info')));
                await clock.tickAsync(30_500);

                assert.strictEqual(
                    pathExistsStub.callCount,
                    61,
                    'Should perform 1 initial check plus 60 retries at 500ms intervals',
                );
                assert.strictEqual((pathExistsStub.firstCall.args[0] as Uri).fsPath, Uri.file(executable).fsPath);
                assert.strictEqual((packageManager.refresh as sinon.SinonStub).callCount, 0);

                await clock.tickAsync(10_000);
                assert.strictEqual(pathExistsStub.callCount, 61, 'Should not schedule additional retries past limit');

                pathExistsStub.resolves(true);
                mockWatcher._createEmitter.fire(Uri.file(path.join(sysPrefix, 'pkg.dist-info')));
                await clock.tickAsync(500);

                assert.strictEqual(pathExistsStub.callCount, 62);
                assert.strictEqual((packageManager.refresh as sinon.SinonStub).callCount, 1);
            } finally {
                clock.restore();
            }
        });

        test('should handle Windows drive-rooted, UNC, and drive-relative executable paths', async () => {
            const clock = sandbox.useFakeTimers();
            const win32IsAbsolute = path.win32.isAbsolute.bind(path.win32);
            sandbox.stub(path, 'isAbsolute').callsFake(win32IsAbsolute);
            try {
                const cases = [
                    {
                        label: 'drive-rooted executable',
                        executable: 'C:\\Users\\test\\env\\Scripts\\python.exe',
                        sysPrefix: 'C:\\Users\\test\\env',
                        expectedCheckPath: 'C:\\Users\\test\\env\\Scripts\\python.exe',
                    },
                    {
                        label: 'UNC executable',
                        executable: '\\\\server\\share\\env\\Scripts\\python.exe',
                        sysPrefix: '\\\\server\\share\\env',
                        expectedCheckPath: '\\\\server\\share\\env\\Scripts\\python.exe',
                    },
                    {
                        label: 'drive-relative executable falls back to absolute sysPrefix',
                        executable: 'C:relative\\python.exe',
                        sysPrefix: 'C:\\Users\\test\\env',
                        expectedCheckPath: 'C:\\Users\\test\\env',
                    },
                ];

                for (const testCase of cases) {
                    pathExistsStub.resetHistory();
                    const mockWatcher = createMockWatcher();
                    createFileSystemWatcherStub.returns(mockWatcher);

                    const env = createMockEnvironment({
                        sysPrefix: testCase.sysPrefix,
                        execInfo: { run: { executable: testCase.executable } },
                    });
                    const packageManager = createMockPackageManager();

                    const disposable = watchPackageChangesForEnvironment(
                        env,
                        packageManager as PackageManager,
                        mockLogOutputChannel as LogOutputChannel,
                    );

                    mockWatcher._changeEmitter.fire(Uri.file(testCase.sysPrefix));
                    await clock.tickAsync(500);

                    assert.strictEqual(pathExistsStub.callCount, 1, testCase.label);
                    assert.strictEqual(
                        (pathExistsStub.firstCall.args[0] as Uri).fsPath,
                        Uri.file(testCase.expectedCheckPath).fsPath,
                        testCase.label,
                    );
                    assert.strictEqual((packageManager.refresh as sinon.SinonStub).callCount, 1, testCase.label);
                    disposable.dispose();
                }
            } finally {
                clock.restore();
            }
        });

        test('should handle POSIX absolute and relative executable paths', async () => {
            const clock = sandbox.useFakeTimers();
            const posixIsAbsolute = path.posix.isAbsolute.bind(path.posix);
            sandbox.stub(path, 'isAbsolute').callsFake(posixIsAbsolute);
            try {
                const cases = [
                    {
                        label: 'POSIX absolute executable',
                        executable: '/home/test/env/bin/python',
                        sysPrefix: '/home/test/env',
                        expectedCheckPath: '/home/test/env/bin/python',
                    },
                    {
                        label: 'POSIX relative executable falls back to absolute sysPrefix',
                        executable: 'bin/python',
                        sysPrefix: '/home/test/env',
                        expectedCheckPath: '/home/test/env',
                    },
                ];

                for (const testCase of cases) {
                    pathExistsStub.resetHistory();
                    const mockWatcher = createMockWatcher();
                    createFileSystemWatcherStub.returns(mockWatcher);

                    const env = createMockEnvironment({
                        sysPrefix: testCase.sysPrefix,
                        execInfo: { run: { executable: testCase.executable } },
                    });
                    const packageManager = createMockPackageManager();

                    const disposable = watchPackageChangesForEnvironment(
                        env,
                        packageManager as PackageManager,
                        mockLogOutputChannel as LogOutputChannel,
                    );

                    mockWatcher._changeEmitter.fire(Uri.file(testCase.sysPrefix));
                    await clock.tickAsync(500);

                    assert.strictEqual(pathExistsStub.callCount, 1, testCase.label);
                    assert.strictEqual(
                        (pathExistsStub.firstCall.args[0] as Uri).fsPath,
                        Uri.file(testCase.expectedCheckPath).fsPath,
                        testCase.label,
                    );
                    assert.strictEqual((packageManager.refresh as sinon.SinonStub).callCount, 1, testCase.label);
                    disposable.dispose();
                }
            } finally {
                clock.restore();
            }
        });

        test('should skip refresh and retries for broken environments with empty or absent executable', async () => {
            const clock = sandbox.useFakeTimers();
            try {
                const brokenEnvs = [
                    createMockEnvironment({
                        sysPrefix: path.resolve('broken-empty-exec'),
                        error: 'Broken virtual environment',
                        execInfo: { run: { executable: '' } },
                    }),
                    createMockEnvironment({
                        sysPrefix: path.resolve('broken-absent-exec'),
                        error: 'Broken virtual environment',
                        execInfo: undefined as unknown as PythonEnvironment['execInfo'],
                    }),
                ];

                for (const env of brokenEnvs) {
                    pathExistsStub.resetHistory();
                    (mockLogOutputChannel.debug as sinon.SinonStub).resetHistory();
                    const mockWatcher = createMockWatcher();
                    createFileSystemWatcherStub.returns(mockWatcher);
                    const packageManager = createMockPackageManager();

                    const disposable = watchPackageChangesForEnvironment(
                        env,
                        packageManager as PackageManager,
                        mockLogOutputChannel as LogOutputChannel,
                    );

                    mockWatcher._changeEmitter.fire(Uri.file(env.sysPrefix));
                    await clock.tickAsync(5_000);

                    assert.strictEqual(pathExistsStub.callCount, 0, 'Should not call pathExists for broken env');
                    assert.strictEqual(
                        (packageManager.refresh as sinon.SinonStub).callCount,
                        0,
                        'Should not refresh broken env without executable',
                    );
                    assert.ok((mockLogOutputChannel.debug as sinon.SinonStub).called);
                    disposable.dispose();
                }
            } finally {
                clock.restore();
            }
        });

        test('should not suppress refresh when environment has error and nonempty bare command executable', async () => {
            const clock = sandbox.useFakeTimers();
            try {
                const mockWatcher = createMockWatcher();
                createFileSystemWatcherStub.returns(mockWatcher);

                const sysPrefix = path.resolve('error-bare-cmd-env');
                const env = createMockEnvironment({
                    sysPrefix,
                    error: 'Environment reported a warning',
                    execInfo: { run: { executable: 'conda' } },
                });
                const packageManager = createMockPackageManager();

                watchPackageChangesForEnvironment(
                    env,
                    packageManager as PackageManager,
                    mockLogOutputChannel as LogOutputChannel,
                );

                mockWatcher._changeEmitter.fire(Uri.file(sysPrefix));
                await clock.tickAsync(500);

                assert.strictEqual(pathExistsStub.callCount, 1);
                assert.strictEqual((pathExistsStub.firstCall.args[0] as Uri).fsPath, Uri.file(sysPrefix).fsPath);
                assert.strictEqual((packageManager.refresh as sinon.SinonStub).callCount, 1);
            } finally {
                clock.restore();
            }
        });

        test('should refresh once per burst without pathExists when neither path is absolute and a provider target exists', async () => {
            const clock = sandbox.useFakeTimers();
            try {
                const mockWatcher = createMockWatcher();
                createFileSystemWatcherStub.returns(mockWatcher);

                const customTargetBase = path.resolve('provider-only-target');
                const env = createMockEnvironment({
                    sysPrefix: '',
                    execInfo: { run: { executable: 'python' } },
                });
                const packageManager = createMockPackageManager();
                (packageManager as PackageManager).getPackageWatchTargets = () => [
                    new RelativePattern(customTargetBase, '**/*.json'),
                ];
                const uriFileSpy = sandbox.spy(Uri, 'file');

                watchPackageChangesForEnvironment(
                    env,
                    packageManager as PackageManager,
                    mockLogOutputChannel as LogOutputChannel,
                );

                const eventUri = Uri.file(path.join(customTargetBase, 'pkg.json'));
                uriFileSpy.resetHistory();

                mockWatcher._createEmitter.fire(eventUri);
                mockWatcher._changeEmitter.fire(eventUri);
                await clock.tickAsync(500);

                assert.strictEqual(pathExistsStub.callCount, 0, 'Should not call pathExists');
                assert.strictEqual(uriFileSpy.callCount, 0, 'Should not pass relative or empty paths to Uri.file');
                assert.strictEqual((packageManager.refresh as sinon.SinonStub).callCount, 1);

                mockWatcher._changeEmitter.fire(eventUri);
                await clock.tickAsync(500);

                assert.strictEqual(pathExistsStub.callCount, 0);
                assert.strictEqual((packageManager.refresh as sinon.SinonStub).callCount, 2);
            } finally {
                clock.restore();
            }
        });

        test('should return an inert disposable when neither path is usable and there are no watch targets', () => {
            const env = createMockEnvironment({
                sysPrefix: '',
                execInfo: { run: { executable: '' } },
            });
            const packageManager = createMockPackageManager();

            const disposable = watchPackageChangesForEnvironment(
                env,
                packageManager as PackageManager,
                mockLogOutputChannel as LogOutputChannel,
            );

            assert.strictEqual(createFileSystemWatcherStub.callCount, 0);
            assert.doesNotThrow(() => {
                disposable.dispose();
                disposable.dispose();
            });
        });

        test('should log and not retry when pathExists throws', async () => {
            const clock = sandbox.useFakeTimers();
            try {
                const mockWatcher = createMockWatcher();
                createFileSystemWatcherStub.returns(mockWatcher);
                pathExistsStub.rejects(new Error('EACCES: permission denied'));

                const env = createMockEnvironment();
                const packageManager = createMockPackageManager();

                watchPackageChangesForEnvironment(
                    env,
                    packageManager as PackageManager,
                    mockLogOutputChannel as LogOutputChannel,
                );

                mockWatcher._changeEmitter.fire(Uri.file(path.resolve('pkg.dist-info')));
                await clock.tickAsync(5_000);

                assert.strictEqual(pathExistsStub.callCount, 1, 'Should not retry after pathExists error');
                assert.strictEqual((packageManager.refresh as sinon.SinonStub).callCount, 0);
                assert.strictEqual((mockLogOutputChannel.error as sinon.SinonStub).callCount, 1);
            } finally {
                clock.restore();
            }
        });

        test('should log warning and keep default watcher when getPackageWatchTargets throws', async () => {
            const clock = sandbox.useFakeTimers();
            try {
                const defaultWatcher = createMockWatcher();
                createFileSystemWatcherStub.returns(defaultWatcher);

                const env = createMockEnvironment({ sysPrefix: path.resolve('throwing-provider-env') });
                const packageManager = createMockPackageManager();
                const getTargetsStub = sandbox.stub().throws(new Error('provider target lookup failed'));
                (packageManager as PackageManager).getPackageWatchTargets = getTargetsStub;

                watchPackageChangesForEnvironment(
                    env,
                    packageManager as PackageManager,
                    mockLogOutputChannel as LogOutputChannel,
                );

                assert.strictEqual(getTargetsStub.callCount, 1);
                assert.strictEqual((mockLogOutputChannel.warn as sinon.SinonStub).callCount, 1);
                assert.strictEqual(createFileSystemWatcherStub.callCount, 1);

                defaultWatcher._changeEmitter.fire(Uri.file(env.sysPrefix));
                await clock.tickAsync(500);
                assert.strictEqual((packageManager.refresh as sinon.SinonStub).callCount, 1);
            } finally {
                clock.restore();
            }
        });

        test('should log warning and keep default watcher when getPackageWatchTargets iterable throws', async () => {
            const clock = sandbox.useFakeTimers();
            try {
                const defaultWatcher = createMockWatcher();
                createFileSystemWatcherStub.returns(defaultWatcher);

                const env = createMockEnvironment({ sysPrefix: path.resolve('throwing-iterable-env') });
                const packageManager = createMockPackageManager();
                (packageManager as PackageManager).getPackageWatchTargets = () =>
                    ({
                        *[Symbol.iterator]() {
                            yield new RelativePattern(env.sysPrefix, '**/*.json');
                            throw new Error('iterable failed mid-iteration');
                        },
                    }) as unknown as RelativePattern[];

                watchPackageChangesForEnvironment(
                    env,
                    packageManager as PackageManager,
                    mockLogOutputChannel as LogOutputChannel,
                );

                assert.strictEqual((mockLogOutputChannel.warn as sinon.SinonStub).callCount, 1);
                assert.strictEqual(createFileSystemWatcherStub.callCount, 1);

                defaultWatcher._changeEmitter.fire(Uri.file(env.sysPrefix));
                await clock.tickAsync(500);
                assert.strictEqual((packageManager.refresh as sinon.SinonStub).callCount, 1);
            } finally {
                clock.restore();
            }
        });

        test('should keep earlier watcher active when creating a later watcher target fails', async () => {
            const clock = sandbox.useFakeTimers();
            try {
                const firstWatcher = createMockWatcher();
                createFileSystemWatcherStub.onFirstCall().returns(firstWatcher);
                createFileSystemWatcherStub.onSecondCall().throws(new Error('watcher creation failed'));

                const env = createMockEnvironment({ sysPrefix: path.resolve('partial-target-env') });
                const packageManager = createMockPackageManager();
                (packageManager as PackageManager).getPackageWatchTargets = () => [
                    new RelativePattern(path.join(env.sysPrefix, 'conda-meta'), '**/*.json'),
                ];

                const disposable = watchPackageChangesForEnvironment(
                    env,
                    packageManager as PackageManager,
                    mockLogOutputChannel as LogOutputChannel,
                );

                assert.strictEqual((mockLogOutputChannel.warn as sinon.SinonStub).callCount, 1);
                assert.ok((firstWatcher.dispose as sinon.SinonStub).notCalled);

                firstWatcher._changeEmitter.fire(Uri.file(env.sysPrefix));
                await clock.tickAsync(500);
                assert.strictEqual((packageManager.refresh as sinon.SinonStub).callCount, 1);

                disposable.dispose();
                disposable.dispose();
                sinon.assert.calledOnce(firstWatcher.dispose as sinon.SinonStub);
            } finally {
                clock.restore();
            }
        });

        test('should dispose partial resources for a failing listener without affecting earlier watchers', async () => {
            const clock = sandbox.useFakeTimers();
            try {
                const firstWatcher = createMockWatcher();
                const changeSubscription = { dispose: sandbox.stub().throws(new Error('listener dispose failed')) };
                const createSubscription = { dispose: sandbox.stub() };
                const failingWatcher = {
                    onDidChange: sandbox.stub().returns(changeSubscription),
                    onDidCreate: sandbox.stub().returns(createSubscription),
                    onDidDelete: sandbox.stub().throws(new Error('onDidDelete registration failed')),
                    dispose: sandbox.stub(),
                };
                createFileSystemWatcherStub.onFirstCall().returns(firstWatcher);
                createFileSystemWatcherStub.onSecondCall().returns(failingWatcher);

                const env = createMockEnvironment({ sysPrefix: path.resolve('partial-listener-env') });
                const packageManager = createMockPackageManager();
                (packageManager as PackageManager).getPackageWatchTargets = () => [
                    new RelativePattern(path.join(env.sysPrefix, 'conda-meta'), '**/*.json'),
                ];

                const disposable = watchPackageChangesForEnvironment(
                    env,
                    packageManager as PackageManager,
                    mockLogOutputChannel as LogOutputChannel,
                );

                sinon.assert.calledOnce(failingWatcher.dispose);
                sinon.assert.calledOnce(changeSubscription.dispose);
                sinon.assert.calledOnce(createSubscription.dispose);
                assert.ok((mockLogOutputChannel.warn as sinon.SinonStub).called);
                assert.ok((firstWatcher.dispose as sinon.SinonStub).notCalled);

                firstWatcher._changeEmitter.fire(Uri.file(env.sysPrefix));
                await clock.tickAsync(500);
                assert.strictEqual((packageManager.refresh as sinon.SinonStub).callCount, 1);

                disposable.dispose();
                sinon.assert.calledOnce(firstWatcher.dispose as sinon.SinonStub);
            } finally {
                clock.restore();
            }
        });

        for (const existsResult of [true, false]) {
            test(`should not refresh or schedule retries when disposed while pathExists is pending and resolves ${existsResult}`, async () => {
                const clock = sandbox.useFakeTimers();
                try {
                    const mockWatcher = createMockWatcher();
                    createFileSystemWatcherStub.returns(mockWatcher);
                    const pendingCheck = createDeferred<boolean>();
                    pathExistsStub.returns(pendingCheck.promise);

                    const env = createMockEnvironment();
                    const packageManager = createMockPackageManager();
                    const resolvePackageManager = sandbox.stub().returns(packageManager);

                    const disposable = watchPackageChangesForEnvironment(
                        env,
                        packageManager as PackageManager,
                        mockLogOutputChannel as LogOutputChannel,
                        resolvePackageManager,
                    );

                    mockWatcher._changeEmitter.fire(Uri.file(path.resolve('pkg.dist-info')));
                    await clock.tickAsync(500);
                    assert.strictEqual(pathExistsStub.callCount, 1);

                    disposable.dispose();
                    pendingCheck.resolve(existsResult);
                    await clock.tickAsync(5_000);

                    assert.strictEqual(resolvePackageManager.callCount, 0);
                    assert.strictEqual((packageManager.refresh as sinon.SinonStub).callCount, 0);
                    assert.strictEqual(pathExistsStub.callCount, 1, 'Should not schedule any retry after disposal');
                } finally {
                    clock.restore();
                }
            });
        }

        test('should allow an already-started refresh to finish cleanly when disposed', async () => {
            const clock = sandbox.useFakeTimers();
            try {
                const mockWatcher = createMockWatcher();
                createFileSystemWatcherStub.returns(mockWatcher);

                const env = createMockEnvironment();
                const pendingRefresh = createDeferred<void>();
                const packageManager: Partial<PackageManager> = {
                    refresh: sandbox.stub().returns(pendingRefresh.promise),
                };

                const disposable = watchPackageChangesForEnvironment(
                    env,
                    packageManager as PackageManager,
                    mockLogOutputChannel as LogOutputChannel,
                );

                mockWatcher._changeEmitter.fire(Uri.file(path.resolve('pkg.dist-info')));
                await clock.tickAsync(500);
                assert.strictEqual((packageManager.refresh as sinon.SinonStub).callCount, 1);

                disposable.dispose();
                pendingRefresh.resolve();
                await clock.tickAsync(0);

                mockWatcher._changeEmitter.fire(Uri.file(path.resolve('pkg2.dist-info')));
                await clock.tickAsync(1_000);
                assert.strictEqual((packageManager.refresh as sinon.SinonStub).callCount, 1);
                assert.strictEqual((mockLogOutputChannel.error as sinon.SinonStub).callCount, 0);
            } finally {
                clock.restore();
            }
        });

        test('should log error without unhandled rejection when resolvePackageManager throws', async () => {
            const clock = sandbox.useFakeTimers();
            try {
                await assertNoUnhandledRejections(async () => {
                    const mockWatcher = createMockWatcher();
                    createFileSystemWatcherStub.returns(mockWatcher);

                    const env = createMockEnvironment();
                    const packageManager = createMockPackageManager();
                    const resolvePackageManager = sandbox.stub().throws(new Error('resolver failed'));

                    watchPackageChangesForEnvironment(
                        env,
                        packageManager as PackageManager,
                        mockLogOutputChannel as LogOutputChannel,
                        resolvePackageManager,
                    );

                    mockWatcher._changeEmitter.fire(Uri.file(path.resolve('pkg.dist-info')));
                    await clock.tickAsync(500);

                    assert.strictEqual((packageManager.refresh as sinon.SinonStub).callCount, 0);
                    assert.strictEqual((mockLogOutputChannel.error as sinon.SinonStub).callCount, 1);
                });
            } finally {
                clock.restore();
            }
        });

        test('should log error without unhandled rejection when packageManager.refresh rejects', async () => {
            const clock = sandbox.useFakeTimers();
            try {
                await assertNoUnhandledRejections(async () => {
                    const mockWatcher = createMockWatcher();
                    createFileSystemWatcherStub.returns(mockWatcher);

                    const env = createMockEnvironment();
                    const packageManager: Partial<PackageManager> = {
                        refresh: sandbox.stub().rejects(new Error('refresh failed')),
                    };

                    watchPackageChangesForEnvironment(
                        env,
                        packageManager as PackageManager,
                        mockLogOutputChannel as LogOutputChannel,
                    );

                    mockWatcher._changeEmitter.fire(Uri.file(path.resolve('pkg.dist-info')));
                    await clock.tickAsync(500);

                    assert.strictEqual((mockLogOutputChannel.error as sinon.SinonStub).callCount, 1);
                });
            } finally {
                clock.restore();
            }
        });

        test('should dispose watchers when disposable is disposed', () => {
            const mockWatcher = createMockWatcher();
            createFileSystemWatcherStub.returns(mockWatcher);

            const env = createMockEnvironment();
            const packageManager = createMockPackageManager();

            const disposable = watchPackageChangesForEnvironment(
                env,
                packageManager as PackageManager,
                mockLogOutputChannel as LogOutputChannel,
            );

            disposable.dispose();

            // Should dispose all watchers
            assert.ok((mockWatcher.dispose as sinon.SinonStub).called, 'Watcher should be disposed');
        });

        test('should return empty disposable when environment has no sysPrefix', () => {
            const env = createMockEnvironment({ sysPrefix: undefined });
            const packageManager = createMockPackageManager();

            const disposable = watchPackageChangesForEnvironment(
                env,
                packageManager as PackageManager,
                mockLogOutputChannel as LogOutputChannel,
            );

            assert.ok(disposable, 'Should return a disposable');
            // Should not create any watchers
            assert.strictEqual(
                createFileSystemWatcherStub.callCount,
                0,
                'Should not create watchers when sysPrefix is missing',
            );
        });
    });

    suite('registerPackageWatchers', () => {
        test('should watch an active environment using its scope package manager', () => {
            const mockWatcher = createMockWatcher();
            createFileSystemWatcherStub.returns(mockWatcher);
            const environmentChanges = new EventEmitter<DidChangeEnvironmentEventArgs>();
            const packageManager = createMockPackageManager();
            packageManager.getPackageWatchTargets = () => [new RelativePattern('/path/to/env/conda-meta', '**/*.json')];
            const internalPackageManager = new InternalPackageManager('conda', packageManager as PackageManager);
            const scope = Uri.file('.');
            const envManagers = {
                onDidChangeActiveEnvironment: environmentChanges.event,
                getPackageManager: sandbox.stub().returns(internalPackageManager),
            } as unknown as EnvironmentManagers;
            const env = createMockEnvironment({ envId: { id: 'conda-env', managerId: 'conda' } });

            registerPackageWatchers(envManagers, mockTerminalActivation, mockLogOutputChannel as LogOutputChannel);
            environmentChanges.fire({ uri: scope, new: env, old: undefined });

            assert.ok((envManagers.getPackageManager as sinon.SinonStub).calledWith(scope));
            assert.strictEqual(
                createFileSystemWatcherStub.callCount,
                2,
                'Should include default and manager-specific watch targets',
            );
        });

        test('should retain a shared environment watcher until all scopes release it', () => {
            const mockWatcher = createMockWatcher();
            createFileSystemWatcherStub.returns(mockWatcher);
            const environmentChanges = new EventEmitter<DidChangeEnvironmentEventArgs>();
            const packageManager = new InternalPackageManager('pip', createMockPackageManager() as PackageManager);
            const envManagers = {
                onDidChangeActiveEnvironment: environmentChanges.event,
                getPackageManager: sandbox.stub().returns(packageManager),
            } as unknown as EnvironmentManagers;
            const env = createMockEnvironment();
            const firstScope = Uri.file('workspace-one');
            const secondScope = Uri.file('workspace-two');

            registerPackageWatchers(envManagers, mockTerminalActivation, mockLogOutputChannel as LogOutputChannel);
            environmentChanges.fire({ uri: firstScope, new: env, old: undefined });
            environmentChanges.fire({ uri: secondScope, new: env, old: undefined });

            assert.strictEqual(createFileSystemWatcherStub.callCount, 1, 'Should share one environment watcher');

            environmentChanges.fire({ uri: firstScope, new: undefined, old: env });
            assert.ok(!(mockWatcher.dispose as sinon.SinonStub).called, 'Should retain watcher for the second scope');

            environmentChanges.fire({ uri: secondScope, new: undefined, old: env });
            assert.ok((mockWatcher.dispose as sinon.SinonStub).called, 'Should dispose watcher after the final scope');
        });

        test('should preserve separate project-bound watchers across runtime installation', async () => {
            createFileSystemWatcherStub.callsFake(() => createMockWatcher());
            const environmentChanges = new EventEmitter<DidChangeEnvironmentEventArgs>();
            const firstScope = Uri.file('workspace-one');
            const secondScope = Uri.file('workspace-two');
            const firstPackageManager = new InternalPackageManager(
                'poetry',
                createMockPackageManager() as PackageManager,
                { name: 'first', uri: firstScope } as PythonProject,
            );
            const secondPackageManager = new InternalPackageManager(
                'poetry',
                createMockPackageManager() as PackageManager,
                { name: 'second', uri: secondScope } as PythonProject,
            );
            const envManagers = {
                onDidChangeActiveEnvironment: environmentChanges.event,
                getPackageManager: sandbox
                    .stub()
                    .callsFake((scope) => (scope === firstScope ? firstPackageManager : secondPackageManager)),
            } as unknown as EnvironmentManagers;
            const env = createMockEnvironment({ sysPrefix: await fs.realpath(process.cwd()) });

            registerPackageWatchers(envManagers, mockTerminalActivation, mockLogOutputChannel as LogOutputChannel);
            environmentChanges.fire({ uri: firstScope, new: env, old: undefined });
            environmentChanges.fire({ uri: secondScope, new: env, old: undefined });

            assert.strictEqual(createFileSystemWatcherStub.callCount, 2);
            const firstWatcher = createFileSystemWatcherStub.firstCall.returnValue;
            const secondWatcher = createFileSystemWatcherStub.secondCall.returnValue;

            await withPackageWatchersPaused(env.sysPrefix, async () => {
                sinon.assert.calledOnce(firstWatcher.dispose);
                sinon.assert.calledOnce(secondWatcher.dispose);
                assert.strictEqual(createFileSystemWatcherStub.callCount, 2);
            });

            assert.strictEqual(createFileSystemWatcherStub.callCount, 4, 'Should restore both project-bound watchers');
        });

        test('should stop watching an environment when the active environment changes', () => {
            const firstWatcher = createMockWatcher();
            const secondWatcher = createMockWatcher();
            createFileSystemWatcherStub.onFirstCall().returns(firstWatcher);
            createFileSystemWatcherStub.onSecondCall().returns(secondWatcher);
            const environmentChanges = new EventEmitter<DidChangeEnvironmentEventArgs>();
            const packageManager = new InternalPackageManager('pip', createMockPackageManager() as PackageManager);
            const envManagers = {
                onDidChangeActiveEnvironment: environmentChanges.event,
                getPackageManager: sandbox.stub().returns(packageManager),
            } as unknown as EnvironmentManagers;
            const scope = Uri.file('workspace');
            const firstEnvironment = createMockEnvironment({ envId: { id: 'env-one', managerId: 'test-manager' } });
            const secondEnvironment = createMockEnvironment({ envId: { id: 'env-two', managerId: 'test-manager' } });

            registerPackageWatchers(envManagers, mockTerminalActivation, mockLogOutputChannel as LogOutputChannel);
            environmentChanges.fire({ uri: scope, new: firstEnvironment, old: undefined });
            environmentChanges.fire({ uri: scope, new: secondEnvironment, old: firstEnvironment });

            assert.ok(
                (firstWatcher.dispose as sinon.SinonStub).called,
                'Should dispose the inactive environment watcher',
            );
            assert.ok(
                !(secondWatcher.dispose as sinon.SinonStub).called,
                'Should retain the active environment watcher',
            );
            assert.strictEqual(createFileSystemWatcherStub.callCount, 2);
        });

        test('should use separate watchers when scopes select different package managers', () => {
            createFileSystemWatcherStub.returns(createMockWatcher());
            const environmentChanges = new EventEmitter<DidChangeEnvironmentEventArgs>();
            const firstScope = Uri.file('workspace-one');
            const secondScope = Uri.file('workspace-two');
            const firstPackageManager = new InternalPackageManager('pip', createMockPackageManager() as PackageManager);
            const secondPackageManager = new InternalPackageManager(
                'conda',
                createMockPackageManager() as PackageManager,
            );
            const envManagers = {
                onDidChangeActiveEnvironment: environmentChanges.event,
                getPackageManager: sandbox
                    .stub()
                    .callsFake((scope) => (scope === firstScope ? firstPackageManager : secondPackageManager)),
            } as unknown as EnvironmentManagers;
            const env = createMockEnvironment();

            registerPackageWatchers(envManagers, mockTerminalActivation, mockLogOutputChannel as LogOutputChannel);
            environmentChanges.fire({ uri: firstScope, new: env, old: undefined });
            environmentChanges.fire({ uri: secondScope, new: env, old: undefined });

            assert.strictEqual(createFileSystemWatcherStub.callCount, 2);
        });

        test('should refresh a shared environment watcher only once per file event', async () => {
            const clock = sandbox.useFakeTimers();
            const mockWatcher = createMockWatcher();
            createFileSystemWatcherStub.returns(mockWatcher);
            const environmentChanges = new EventEmitter<DidChangeEnvironmentEventArgs>();
            const packageManager = createMockPackageManager();
            const internalPackageManager = new InternalPackageManager('pip', packageManager as PackageManager);
            const envManagers = {
                onDidChangeActiveEnvironment: environmentChanges.event,
                getPackageManager: sandbox.stub().returns(internalPackageManager),
            } as unknown as EnvironmentManagers;
            const env = createMockEnvironment();

            registerPackageWatchers(envManagers, mockTerminalActivation, mockLogOutputChannel as LogOutputChannel);
            environmentChanges.fire({ uri: Uri.file('workspace-one'), new: env, old: undefined });
            environmentChanges.fire({ uri: Uri.file('workspace-two'), new: env, old: undefined });
            mockWatcher._changeEmitter.fire(Uri.file('/path/to/pkg.dist-info/METADATA'));
            await clock.tickAsync(600);

            assert.strictEqual((packageManager.refresh as sinon.SinonStub).callCount, 1);
        });

        test('should watch an environment activated only in a terminal', () => {
            const mockWatcher = createMockWatcher();
            createFileSystemWatcherStub.returns(mockWatcher);
            const environmentChanges = new EventEmitter<DidChangeEnvironmentEventArgs>();
            const packageManager = new InternalPackageManager('pip', createMockPackageManager() as PackageManager);
            const env = createMockEnvironment({ envId: { id: 'terminal-env', managerId: 'terminal-manager' } });
            const terminal = { name: 'terminal' } as Terminal;
            const envManagers = {
                onDidChangeActiveEnvironment: environmentChanges.event,
                getPackageManager: sandbox
                    .stub()
                    .callsFake((context) => (context === env ? packageManager : undefined)),
            } as unknown as EnvironmentManagers;

            registerPackageWatchers(envManagers, mockTerminalActivation, mockLogOutputChannel as LogOutputChannel);
            terminalActivationChanges.fire({ terminal, environment: env, activated: true });

            assert.ok((envManagers.getPackageManager as sinon.SinonStub).calledWith(env));
            assert.strictEqual(createFileSystemWatcherStub.callCount, 1);
        });

        test('should reuse a project-scoped watcher for terminal activation', () => {
            createFileSystemWatcherStub.returns(createMockWatcher());
            const environmentChanges = new EventEmitter<DidChangeEnvironmentEventArgs>();
            const scope = Uri.file('workspace');
            const project = { name: 'project', uri: scope } as PythonProject;
            const rootManager = new InternalPackageManager('poetry', {
                ...createMockPackageManager(),
                createForProject: () => createMockPackageManager() as PackageManager,
            } as PackageManager);
            const scopedManager = new InternalPackageManager(
                'poetry',
                createMockPackageManager() as PackageManager,
                project,
            );
            const env = createMockEnvironment();
            const terminal = { name: 'terminal' } as Terminal;
            const envManagers = {
                onDidChangeActiveEnvironment: environmentChanges.event,
                getPackageManager: sandbox
                    .stub()
                    .callsFake((context) => (context instanceof Uri ? scopedManager : rootManager)),
            } as unknown as EnvironmentManagers;

            registerPackageWatchers(envManagers, mockTerminalActivation, mockLogOutputChannel as LogOutputChannel);
            environmentChanges.fire({ uri: scope, new: env, old: undefined });
            terminalActivationChanges.fire({ terminal, environment: env, activated: true });

            assert.strictEqual(createFileSystemWatcherStub.callCount, 1);
            assert.ok((envManagers.getPackageManager as sinon.SinonStub).calledWith(scope));
        });

        test('should skip terminal-only watchers for project-aware package managers', () => {
            const environmentChanges = new EventEmitter<DidChangeEnvironmentEventArgs>();
            const packageManager = new InternalPackageManager('poetry', {
                ...createMockPackageManager(),
                createForProject: () => createMockPackageManager() as PackageManager,
            } as PackageManager);
            const env = createMockEnvironment();
            const terminal = { name: 'terminal' } as Terminal;
            const envManagers = {
                onDidChangeActiveEnvironment: environmentChanges.event,
                getPackageManager: sandbox.stub().returns(packageManager),
            } as unknown as EnvironmentManagers;

            registerPackageWatchers(envManagers, mockTerminalActivation, mockLogOutputChannel as LogOutputChannel);
            terminalActivationChanges.fire({ terminal, environment: env, activated: true });

            assert.strictEqual(createFileSystemWatcherStub.callCount, 0);
            assert.ok(
                (mockLogOutputChannel.debug as sinon.SinonStub).calledWith(
                    'Skipping unscoped package watcher for project-aware manager poetry',
                ),
            );
        });

        test('should release a terminal environment watcher when the terminal closes', () => {
            const mockWatcher = createMockWatcher();
            createFileSystemWatcherStub.returns(mockWatcher);
            const terminalClose = new EventEmitter<Terminal>();
            (windowApis.onDidCloseTerminal as sinon.SinonStub).callsFake((listener) => terminalClose.event(listener));
            const environmentChanges = new EventEmitter<DidChangeEnvironmentEventArgs>();
            const packageManager = new InternalPackageManager('pip', createMockPackageManager() as PackageManager);
            const env = createMockEnvironment();
            const terminal = { name: 'terminal' } as Terminal;
            const envManagers = {
                onDidChangeActiveEnvironment: environmentChanges.event,
                getPackageManager: sandbox.stub().returns(packageManager),
            } as unknown as EnvironmentManagers;

            registerPackageWatchers(envManagers, mockTerminalActivation, mockLogOutputChannel as LogOutputChannel);
            terminalActivationChanges.fire({ terminal, environment: env, activated: true });
            terminalClose.fire(terminal);

            assert.ok((mockWatcher.dispose as sinon.SinonStub).called);
            terminalClose.dispose();
        });

        test('should ignore delayed activation after the terminal closes', () => {
            const terminalClose = new EventEmitter<Terminal>();
            (windowApis.onDidCloseTerminal as sinon.SinonStub).callsFake((listener) => terminalClose.event(listener));
            const environmentChanges = new EventEmitter<DidChangeEnvironmentEventArgs>();
            const packageManager = new InternalPackageManager('pip', createMockPackageManager() as PackageManager);
            const env = createMockEnvironment();
            const terminal = { name: 'terminal' } as Terminal;
            const envManagers = {
                onDidChangeActiveEnvironment: environmentChanges.event,
                getPackageManager: sandbox.stub().returns(packageManager),
            } as unknown as EnvironmentManagers;

            registerPackageWatchers(envManagers, mockTerminalActivation, mockLogOutputChannel as LogOutputChannel);
            terminalClose.fire(terminal);
            terminalActivationChanges.fire({ terminal, environment: env, activated: true });

            assert.strictEqual(createFileSystemWatcherStub.callCount, 0);
            terminalClose.dispose();
        });

        test('should dispose the final scoped watcher when its active environment is cleared', () => {
            const mockWatcher = createMockWatcher();
            createFileSystemWatcherStub.returns(mockWatcher);
            const environmentChanges = new EventEmitter<DidChangeEnvironmentEventArgs>();
            const packageManager = new InternalPackageManager('pip', createMockPackageManager() as PackageManager);
            const envManagers = {
                onDidChangeActiveEnvironment: environmentChanges.event,
                getPackageManager: sandbox.stub().returns(packageManager),
            } as unknown as EnvironmentManagers;
            const scope = Uri.file('project');
            const env = createMockEnvironment();

            registerPackageWatchers(envManagers, mockTerminalActivation, mockLogOutputChannel as LogOutputChannel);
            environmentChanges.fire({ uri: scope, new: env, old: undefined });
            environmentChanges.fire({ uri: scope, new: undefined, old: env });

            assert.ok((mockWatcher.dispose as sinon.SinonStub).calledOnce);
        });

        test('should rebind a scoped watcher when the effective package manager changes', () => {
            const firstWatcher = createMockWatcher();
            const secondWatcher = createMockWatcher();
            createFileSystemWatcherStub.onFirstCall().returns(firstWatcher);
            createFileSystemWatcherStub.onSecondCall().returns(secondWatcher);
            const configurationChanges = new EventEmitter<{ affectsConfiguration(section: string): boolean }>();
            (workspaceApis.onDidChangeConfiguration as sinon.SinonStub).callsFake((listener) =>
                configurationChanges.event(listener),
            );
            const environmentChanges = new EventEmitter<DidChangeEnvironmentEventArgs>();
            const project = { name: 'project', uri: Uri.file('workspace') } as PythonProject;
            const firstPackageManager = new InternalPackageManager(
                'first',
                createMockPackageManager() as PackageManager,
                project,
            );
            const secondPackageManager = new InternalPackageManager(
                'second',
                createMockPackageManager() as PackageManager,
                project,
            );
            let selectedPackageManager = firstPackageManager;
            const envManagers = {
                onDidChangeActiveEnvironment: environmentChanges.event,
                getPackageManager: sandbox.stub().callsFake(() => selectedPackageManager),
            } as unknown as EnvironmentManagers;
            const scope = Uri.file('workspace');
            const env = createMockEnvironment();

            registerPackageWatchers(envManagers, mockTerminalActivation, mockLogOutputChannel as LogOutputChannel);
            environmentChanges.fire({ uri: scope, new: env, old: undefined });
            selectedPackageManager = secondPackageManager;
            configurationChanges.fire({
                affectsConfiguration: (section) => section === 'python-envs.defaultPackageManager',
            });

            assert.ok((firstWatcher.dispose as sinon.SinonStub).called);
            assert.ok(!(secondWatcher.dispose as sinon.SinonStub).called);
            assert.strictEqual(createFileSystemWatcherStub.callCount, 2);
            configurationChanges.dispose();
        });

        test('should resolve the current scoped manager when refreshing', async () => {
            const clock = sandbox.useFakeTimers();
            const mockWatcher = createMockWatcher();
            createFileSystemWatcherStub.returns(mockWatcher);
            const environmentChanges = new EventEmitter<DidChangeEnvironmentEventArgs>();
            const project = { name: 'project', uri: Uri.file('workspace') } as PythonProject;
            const firstProvider = createMockPackageManager();
            const secondProvider = createMockPackageManager();
            const firstManager = new InternalPackageManager(
                'poetry',
                firstProvider as PackageManager,
                project,
            );
            const secondManager = new InternalPackageManager(
                'poetry',
                secondProvider as PackageManager,
                { name: 'replacement', uri: project.uri } as PythonProject,
            );
            const rootProvider = createMockPackageManager();
            const rootManager = new InternalPackageManager('poetry', rootProvider as PackageManager);
            let selectedManager = firstManager;
            const envManagers = {
                onDidChangeActiveEnvironment: environmentChanges.event,
                getPackageManager: sandbox.stub().callsFake(() => selectedManager),
            } as unknown as EnvironmentManagers;
            const env = createMockEnvironment();

            registerPackageWatchers(envManagers, mockTerminalActivation, mockLogOutputChannel as LogOutputChannel);
            environmentChanges.fire({ uri: project.uri, new: env, old: undefined });

            selectedManager = secondManager;
            mockWatcher._changeEmitter.fire(Uri.file('replacement.dist-info'));
            await clock.tickAsync(600);

            assert.ok((firstProvider.refresh as sinon.SinonStub).notCalled);
            assert.ok((secondProvider.refresh as sinon.SinonStub).calledOnceWithExactly(env));

            selectedManager = rootManager;
            mockWatcher._changeEmitter.fire(Uri.file('removed.dist-info'));
            await clock.tickAsync(600);

            assert.ok((secondProvider.refresh as sinon.SinonStub).calledOnce);
            assert.ok((rootProvider.refresh as sinon.SinonStub).notCalled);
        });
    });
});
