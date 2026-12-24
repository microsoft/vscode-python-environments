// Copyright (c) Microsoft Corporation. All rights reserved.
// Licensed under the MIT License.

import * as fse from 'fs-extra';
import * as path from 'path';
import {
    ConfigurationTarget,
    Disposable,
    EnvironmentVariableScope,
    GlobalEnvironmentVariableCollection,
    Memento,
    Uri,
    workspace,
    WorkspaceFolder,
} from 'vscode';
import { ActivationStrings, Common } from '../../common/localize';
import { traceError, traceLog, traceVerbose } from '../../common/logging';
import { getGlobalPersistentState } from '../../common/persistentState';
import { resolveVariables } from '../../common/utils/internalVariables';
import { showInformationMessage } from '../../common/window.apis';
import { getConfiguration, getWorkspaceFile, getWorkspaceFolder } from '../../common/workspace.apis';
import { EnvVarManager } from '../execution/envVariableManager';
import { BASH_ENV_KEY, BASH_OLD_ENV_KEY } from './shells/bash/bashConstants';
import { CMD_ENV_KEY } from './shells/cmd/cmdConstants';
import { FISH_ENV_KEY, FISH_OLD_ENV_KEY } from './shells/fish/fishConstants';
import { POWERSHELL_ENV_KEY, POWERSHELL_OLD_ENV_KEY } from './shells/pwsh/pwshConstants';
import { ZSH_ENV_KEY, ZSH_OLD_ENV_KEY } from './shells/zsh/zshConstants';

export const ENV_FILE_NOTIFICATION_DONT_SHOW_KEY = 'python-envs:terminal:ENV_FILE_NOTIFICATION_DONT_SHOW';
export const ENV_VAR_KEYS_STATE_KEY = 'python-envs:terminal:ENV_VAR_KEYS';

const SHELL_ACTIVATION_ENV_KEYS = new Set<string>([
    BASH_ENV_KEY,
    BASH_OLD_ENV_KEY,
    ZSH_ENV_KEY,
    ZSH_OLD_ENV_KEY,
    POWERSHELL_ENV_KEY,
    POWERSHELL_OLD_ENV_KEY,
    FISH_ENV_KEY,
    FISH_OLD_ENV_KEY,
    CMD_ENV_KEY,
]);

/**
 * Manages injection of workspace-specific environment variables into VS Code terminals
 * using the GlobalEnvironmentVariableCollection API.
 */
export class TerminalEnvVarInjector implements Disposable {
    private disposables: Disposable[] = [];
    // Track which .env variables we've set for each workspace to avoid clearing shell activation variables
    private envVarKeys: Map<string, Set<string>> = new Map();
    private envVarKeysLoaded = false;
    private refreshGenerations: Map<string, number> = new Map();
    private envFileNotificationShown = false;

    constructor(
        private readonly envVarCollection: GlobalEnvironmentVariableCollection,
        private readonly envVarManager: EnvVarManager,
        private readonly workspaceState?: Memento,
    ) {
        this.initialize();
    }

    /**
     * Initialize the injector by setting up watchers and injecting initial environment variables.
     */
    private async initialize(): Promise<void> {
        traceVerbose('TerminalEnvVarInjector: Initializing environment variable injection');

        // Listen for environment variable changes from the manager
        this.disposables.push(
            this.envVarManager.onDidChangeEnvironmentVariables((args) => {
                if (!args.uri) {
                    // No specific URI, reload all workspaces
                    return this.updateEnvironmentVariables().catch((error) => {
                        traceError('Failed to update environment variables:', error);
                    });
                }

                const affectedWorkspace = getWorkspaceFolder(args.uri);
                if (!affectedWorkspace) {
                    // No workspace folder found for this URI, reloading all workspaces
                    return this.updateEnvironmentVariables().catch((error) => {
                        traceError('Failed to update environment variables:', error);
                    });
                }

                // Check if env file injection is enabled when variables change
                const config = getConfiguration('python', args.uri);
                const useEnvFile = config.get<boolean>('terminal.useEnvFile', false);
                const envFilePath = config.get<string>('envFile');

                // Only show notification when env vars change and we have an env file but injection is disabled
                if (!useEnvFile && envFilePath) {
                    this.showEnvFileNotification(affectedWorkspace).catch((error) => {
                        traceError('Failed to handle env file notification:', error);
                    });
                }

                return this.updateEnvironmentVariables(affectedWorkspace).catch((error) => {
                    traceError('Failed to update environment variables:', error);
                });
            }),
        );

        // Listen for changes to the python.envFile setting
        this.disposables.push(
            workspace.onDidChangeConfiguration((e) => {
                if (e.affectsConfiguration('python.envFile') || e.affectsConfiguration('python.terminal.useEnvFile')) {
                    traceVerbose(
                        'TerminalEnvVarInjector: python.envFile or python.terminal.useEnvFile setting changed, updating environment variables',
                    );
                    this.updateEnvironmentVariables().catch((error) => {
                        traceError('Failed to update environment variables:', error);
                    });
                }
            }),
        );

        // Initial load of environment variables
        await this.updateEnvironmentVariables();
    }

    /**
     * Update environment variables in the terminal collection.
     */
    private async updateEnvironmentVariables(workspaceFolder?: WorkspaceFolder): Promise<void> {
        try {
            this.ensurePersistedKeysLoaded();

            let workspaceUpdates: { folder: WorkspaceFolder; generation: number }[];
            if (workspaceFolder) {
                workspaceUpdates = [
                    {
                        folder: workspaceFolder,
                        generation: this.beginWorkspaceRefresh(workspaceFolder),
                    },
                ];
                traceVerbose(
                    `TerminalEnvVarInjector: Updating environment variables for workspace: ${workspaceFolder.uri.fsPath}`,
                );
            } else {
                // No provided workspace - update all workspaces
                const workspaceFolders = workspace.workspaceFolders ?? [];
                const activeWorkspaceKeys = new Set(workspaceFolders.map((folder) => folder.uri.fsPath));

                // Clean up persisted .env variables for workspace folders that were removed.
                for (const trackedWorkspaceKey of Array.from(this.envVarKeys.keys())) {
                    if (!activeWorkspaceKeys.has(trackedWorkspaceKey)) {
                        try {
                            const removedScope = this.getEnvironmentVariableCollectionScoped({
                                workspaceFolder: {
                                    uri: Uri.file(trackedWorkspaceKey),
                                    name: path.basename(trackedWorkspaceKey),
                                    index: 0,
                                },
                            });
                            await this.clearTrackedEnvVariables(removedScope, trackedWorkspaceKey);
                        } catch (error) {
                            traceError(
                                `TerminalEnvVarInjector: Failed clearing removed workspace ${trackedWorkspaceKey}:`,
                                error,
                            );
                        }
                    }
                }

                if (workspaceFolders.length === 0) {
                    traceVerbose('TerminalEnvVarInjector: No workspace folders found, skipping env var injection');
                    return;
                }

                traceVerbose('TerminalEnvVarInjector: Updating environment variables for all workspaces');
                workspaceUpdates = workspaceFolders.map((folder) => ({
                    folder,
                    generation: this.beginWorkspaceRefresh(folder),
                }));
            }

            for (const { folder, generation } of workspaceUpdates) {
                await this.injectEnvironmentVariablesForWorkspace(folder, generation);
            }

            traceVerbose('TerminalEnvVarInjector: Environment variable injection completed');
        } catch (error) {
            traceError('TerminalEnvVarInjector: Error updating environment variables:', error);
        }
    }

    /**
     * Inject environment variables for a specific workspace.
     */
    private async injectEnvironmentVariablesForWorkspace(
        workspaceFolder: WorkspaceFolder,
        generation: number,
    ): Promise<void> {
        const workspaceUri = workspaceFolder.uri;
        const workspaceKey = workspaceUri.fsPath;

        try {
            const envVars = await this.envVarManager.getEnvironmentVariables(workspaceUri);

            // use scoped environment variable collection
            const envVarScope = this.getEnvironmentVariableCollectionScoped({ workspaceFolder });

            // Check if env file injection is enabled
            const config = getConfiguration('python', workspaceUri);
            const useEnvFile = config.get<boolean>('terminal.useEnvFile', false);
            const envFilePath = config.get<string>('envFile');

            if (!useEnvFile) {
                traceVerbose(
                    `TerminalEnvVarInjector: Env file injection disabled for workspace: ${workspaceUri.fsPath}`,
                );
                if (!this.isCurrentWorkspaceRefresh(workspaceFolder, generation)) {
                    return;
                }
                // Clear only the .env variables we previously set, not shell activation variables
                await this.clearTrackedEnvVariables(envVarScope, workspaceKey);
                return;
            }

            // Track which .env file is being used for logging
            const resolvedEnvFilePath: string | undefined = envFilePath
                ? path.resolve(workspaceUri.fsPath, resolveVariables(envFilePath, workspaceUri))
                : undefined;
            const defaultEnvFilePath: string = path.join(workspaceUri.fsPath, '.env');

            const activeEnvFilePath =
                resolvedEnvFilePath && (await fse.pathExists(resolvedEnvFilePath))
                    ? resolvedEnvFilePath
                    : (await fse.pathExists(defaultEnvFilePath))
                      ? defaultEnvFilePath
                      : undefined;
            if (!this.isCurrentWorkspaceRefresh(workspaceFolder, generation)) {
                return;
            }
            if (activeEnvFilePath) {
                traceVerbose(`TerminalEnvVarInjector: Using env file: ${activeEnvFilePath}`);
            } else {
                traceVerbose(
                    `TerminalEnvVarInjector: No .env file found for workspace: ${workspaceUri.fsPath}, not injecting environment variables.`,
                );
                // Clear only the .env variables we previously set, not shell activation variables
                await this.clearTrackedEnvVariables(envVarScope, workspaceKey);
                return;
            }

            // Get previously tracked (or legacy persisted) keys for this workspace
            const previousKeys = this.getPreviousKeys(envVarScope, workspaceKey);
            const currentKeys = new Set<string>();

            // Delete variables that were previously set but are no longer in the .env file.
            // This ensures that when variables are commented out or removed from .env,
            // they are properly removed from the terminal environment without affecting
            // shell activation variables set by ShellStartupActivationVariablesManager.
            for (const key of previousKeys) {
                if (!(key in envVars) || envVars[key] === undefined) {
                    envVarScope.delete(key);
                }
            }

            // Set/update current variables
            for (const [key, value] of Object.entries(envVars)) {
                if (value !== undefined) {
                    envVarScope.replace(key, value);
                    currentKeys.add(key);
                }
            }

            // Update tracking with current keys and persist across reloads
            this.envVarKeys.set(workspaceKey, currentKeys);
            await this.persistEnvVarKeys();
        } catch (error) {
            traceError(
                `TerminalEnvVarInjector: Error injecting environment variables for workspace ${workspaceUri.fsPath}:`,
                error,
            );
        }
    }

    private beginWorkspaceRefresh(workspaceFolder: WorkspaceFolder): number {
        const workspaceKey = workspaceFolder.uri.fsPath;
        const generation = (this.refreshGenerations.get(workspaceKey) ?? 0) + 1;
        this.refreshGenerations.set(workspaceKey, generation);
        return generation;
    }

    private isCurrentWorkspaceRefresh(workspaceFolder: WorkspaceFolder, generation: number): boolean {
        return this.refreshGenerations.get(workspaceFolder.uri.fsPath) === generation;
    }

    /**
     * Offer to enable env file injection for the affected workspace folder or suppress future reminders.
     */
    private async showEnvFileNotification(workspaceFolder: WorkspaceFolder): Promise<void> {
        if (this.envFileNotificationShown) {
            return;
        }
        this.envFileNotificationShown = true;

        const state = await getGlobalPersistentState();
        const dontShow = await state.get<boolean>(ENV_FILE_NOTIFICATION_DONT_SHOW_KEY);
        if (dontShow) {
            return;
        }

        const isFolderScope = !!getWorkspaceFile();
        const enable = isFolderScope ? ActivationStrings.enableForFolder : ActivationStrings.enableForWorkspace;
        const message = isFolderScope
            ? ActivationStrings.envFileInjectionDisabledForFolder(workspaceFolder.name)
            : ActivationStrings.envFileInjectionDisabled;
        const result = await showInformationMessage(message, enable, Common.dontShowAgain);
        if (result === enable) {
            const config = getConfiguration('python', workspaceFolder.uri);
            await config.update(
                'terminal.useEnvFile',
                true,
                isFolderScope ? ConfigurationTarget.WorkspaceFolder : ConfigurationTarget.Workspace,
            );
        } else if (result === Common.dontShowAgain) {
            await state.set(ENV_FILE_NOTIFICATION_DONT_SHOW_KEY, true);
            traceLog(`User selected "Don't Show Again" for env file notification`);
        }
    }

    /**
     * Dispose of the injector and clean up resources.
     */
    dispose(): void {
        traceVerbose('TerminalEnvVarInjector: Disposing');
        this.disposables.forEach((disposable) => disposable.dispose());
        this.disposables = [];

        // Clear all environment variables from the collection
        this.envVarCollection.clear();
    }

    private getEnvironmentVariableCollectionScoped(scope: EnvironmentVariableScope = {}) {
        const envVarCollection = this.envVarCollection as GlobalEnvironmentVariableCollection;
        return envVarCollection.getScoped(scope);
    }

    /**
     * Clear only the .env variables we've tracked, not shell activation variables.
     */
    private async clearTrackedEnvVariables(
        envVarScope: ReturnType<GlobalEnvironmentVariableCollection['getScoped']>,
        workspaceKey: string,
    ): Promise<void> {
        const trackedKeys = this.getPreviousKeys(envVarScope, workspaceKey);
        for (const key of trackedKeys) {
            envVarScope.delete(key);
        }
        if (this.envVarKeys.delete(workspaceKey)) {
            await this.persistEnvVarKeys();
        }
    }

    private ensurePersistedKeysLoaded(): void {
        if (this.envVarKeysLoaded || !this.workspaceState) {
            return;
        }
        this.envVarKeysLoaded = true;
        const persisted = this.workspaceState.get<Record<string, string[]>>(ENV_VAR_KEYS_STATE_KEY);
        if (persisted) {
            for (const [workspaceKey, keys] of Object.entries(persisted)) {
                if (Array.isArray(keys)) {
                    this.envVarKeys.set(workspaceKey, new Set(keys));
                }
            }
        }
    }

    private async persistEnvVarKeys(): Promise<void> {
        if (!this.workspaceState) {
            return;
        }
        const serialized: Record<string, string[]> = {};
        for (const [workspaceKey, keys] of this.envVarKeys.entries()) {
            if (keys.size > 0) {
                serialized[workspaceKey] = Array.from(keys);
            }
        }
        try {
            await this.workspaceState.update(
                ENV_VAR_KEYS_STATE_KEY,
                Object.keys(serialized).length > 0 ? serialized : undefined,
            );
        } catch (error) {
            traceError('TerminalEnvVarInjector: Failed to persist tracked environment variable keys:', error);
        }
    }

    private getPreviousKeys(
        envVarScope: ReturnType<GlobalEnvironmentVariableCollection['getScoped']>,
        workspaceKey: string,
    ): Set<string> {
        const tracked = this.envVarKeys.get(workspaceKey);
        if (tracked) {
            return new Set(tracked);
        }
        // On first run before persisted key state exists, adopt any non-shell-activation
        // entries already stored in VS Code's persistent collection for this workspace.
        const discovered = new Set<string>();
        if (typeof envVarScope?.forEach === 'function') {
            envVarScope.forEach((variable) => {
                if (!SHELL_ACTIVATION_ENV_KEYS.has(variable)) {
                    discovered.add(variable);
                }
            });
        }
        return discovered;
    }
}
