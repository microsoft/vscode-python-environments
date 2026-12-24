import * as fsapi from 'fs-extra';
import * as path from 'path';
import { Event, EventEmitter, FileChangeType, FileSystemWatcher, RelativePattern, Uri } from 'vscode';
import { Disposable } from 'vscode-jsonrpc';
import { DidChangeEnvironmentVariablesEventArgs, PythonEnvironmentVariablesApi } from '../../api';
import { resolveVariables } from '../../common/utils/internalVariables';
import {
    createFileSystemWatcher,
    getConfiguration,
    getWorkspaceFolder,
    getWorkspaceFolders,
    onDidChangeConfiguration,
    onDidChangeWorkspaceFolders,
} from '../../common/workspace.apis';
import type { PythonProjectManager } from '../projectManager';
import { mergeEnvVariables, parseEnvFile } from './envVarUtils';

/**
 * Returns true if the path resolves (following symlinks) to a regular file.
 * Missing paths and paths with a non-directory parent are treated as absent;
 * other errors (for example, permission errors) are propagated.
 */
async function isEnvFile(filePath: string): Promise<boolean> {
    try {
        return (await fsapi.stat(filePath)).isFile();
    } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'ENOENT' || code === 'ENOTDIR') {
            return false;
        }
        throw error;
    }
}

/**
 * Escapes glob metacharacters in a literal path segment using VS Code bracket expressions.
 */
function escapeGlobSegment(value: string): string {
    return value.replace(/[*?[\]{}]/g, '[$&]');
}

export interface EnvVarManager extends PythonEnvironmentVariablesApi, Disposable {}

export class PythonEnvVariableManager implements EnvVarManager {
    private disposables: Disposable[] = [];
    private customEnvWatcherDisposables: Disposable[] = [];

    private _onDidChangeEnvironmentVariables;
    private watcher;

    constructor(private pm: PythonProjectManager) {
        this._onDidChangeEnvironmentVariables = new EventEmitter<DidChangeEnvironmentVariablesEventArgs>();
        this.onDidChangeEnvironmentVariables = this._onDidChangeEnvironmentVariables.event;

        this.watcher = createFileSystemWatcher('**/.env');
        this.disposables.push(this._onDidChangeEnvironmentVariables);
        this.registerWatcher(this.watcher);

        this.refreshCustomEnvWatchers();

        const configDisposable = onDidChangeConfiguration((e) => {
            if (e.affectsConfiguration('python.envFile')) {
                this.refreshCustomEnvWatchers();
            }
        });
        if (configDisposable) {
            this.disposables.push(configDisposable);
        }

        const foldersDisposable = onDidChangeWorkspaceFolders(() => {
            this.refreshCustomEnvWatchers();
        });
        if (foldersDisposable) {
            this.disposables.push(foldersDisposable);
        }
    }

    private registerWatcher(watcher: FileSystemWatcher, targetDisposables: Disposable[] = this.disposables): void {
        targetDisposables.push(
            watcher,
            watcher.onDidCreate((e) =>
                this._onDidChangeEnvironmentVariables.fire({ uri: e, changeType: FileChangeType?.Created ?? 2 }),
            ),
            watcher.onDidChange((e) =>
                this._onDidChangeEnvironmentVariables.fire({ uri: e, changeType: FileChangeType?.Changed ?? 1 }),
            ),
            watcher.onDidDelete((e) =>
                this._onDidChangeEnvironmentVariables.fire({ uri: e, changeType: FileChangeType?.Deleted ?? 3 }),
            ),
        );
    }

    private refreshCustomEnvWatchers(): void {
        this.customEnvWatcherDisposables.forEach((d) => d.dispose());
        this.customEnvWatcherDisposables = [];

        const seenPaths = new Set<string>();
        const folders = getWorkspaceFolders() ?? [];
        for (const folder of folders) {
            const config = getConfiguration('python', folder.uri);
            const rawEnvFile = config.get<string>('envFile');
            if (!rawEnvFile) {
                continue;
            }
            const resolvedPath = path.normalize(path.resolve(folder.uri.fsPath, resolveVariables(rawEnvFile, folder.uri)));
            // `**/.env` already covers files named `.env` inside workspace folders.
            if (path.basename(resolvedPath) === '.env') {
                continue;
            }
            const dedupKey = process.platform === 'win32' ? resolvedPath.toLowerCase() : resolvedPath;
            if (seenPaths.has(dedupKey)) {
                continue;
            }
            seenPaths.add(dedupKey);
            const customWatcher = createFileSystemWatcher(
                new RelativePattern(path.dirname(resolvedPath), escapeGlobSegment(path.basename(resolvedPath))),
            );
            this.registerWatcher(customWatcher, this.customEnvWatcherDisposables);
        }
    }

    async getEnvironmentVariables(
        uri: Uri | undefined,
        overrides?: ({ [key: string]: string | undefined } | Uri)[],
        baseEnvVar?: { [key: string]: string | undefined },
    ): Promise<{ [key: string]: string | undefined }> {
        const project = uri ? this.pm.get(uri) : undefined;
        const workspaceFolder = !project && uri ? getWorkspaceFolder(uri) : undefined;
        const scopeUri = project?.uri ?? workspaceFolder?.uri;

        const base = baseEnvVar || { ...process.env };
        let env = base;

        const config = getConfiguration('python', scopeUri ?? uri);
        let envFilePath = config.get<string>('envFile');
        const baseDir = (scopeUri ?? uri)?.fsPath;
        envFilePath = envFilePath
            ? path.normalize(
                  baseDir ? path.resolve(baseDir, resolveVariables(envFilePath, uri)) : resolveVariables(envFilePath, uri),
              )
            : undefined;

        if (envFilePath && (await isEnvFile(envFilePath))) {
            const other = await parseEnvFile(Uri.file(envFilePath));
            env = mergeEnvVariables(env, other);
        }

        let projectEnvFilePath = scopeUri ? path.normalize(path.join(scopeUri.fsPath, '.env')) : undefined;
        if (
            projectEnvFilePath &&
            projectEnvFilePath?.toLowerCase() !== envFilePath?.toLowerCase() &&
            (await isEnvFile(projectEnvFilePath))
        ) {
            const other = await parseEnvFile(Uri.file(projectEnvFilePath));
            env = mergeEnvVariables(env, other);
        }

        if (overrides) {
            for (const override of overrides) {
                const other = override instanceof Uri ? await parseEnvFile(override) : override;
                env = mergeEnvVariables(env, other);
            }
        }

        return env;
    }

    onDidChangeEnvironmentVariables: Event<DidChangeEnvironmentVariablesEventArgs>;

    dispose(): void {
        this.customEnvWatcherDisposables.forEach((d) => d.dispose());
        this.customEnvWatcherDisposables = [];
        this.disposables.forEach((disposable) => disposable.dispose());
    }
}
