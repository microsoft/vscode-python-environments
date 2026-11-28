import * as fs from 'fs-extra';
import * as path from 'path';
import { commands, l10n, MarkdownString, QuickInputButtons, Uri } from 'vscode';
import { PythonEnvironment, PythonProject, PythonProjectCreator, PythonProjectCreatorOptions } from '../../api';
import { NEW_PROJECT_TEMPLATES_FOLDER, VENV_MANAGER_ID } from '../../common/constants';
import { traceError } from '../../common/logging';
import { showErrorMessage, showInputBoxWithButtons, showTextDocument } from '../../common/window.apis';
import { getWorkspaceFolders } from '../../common/workspace.apis';
import type { EnvironmentManagers } from '../envManagers';
import type { PythonProjectManager } from '../projectManager';
import {
    isCopilotInstalled,
    manageCopilotInstructionsFile,
    manageLaunchJsonFile,
    promptForVenv,
    replaceInFilesAndNames,
} from './creationHelpers';

function validateProjectName(value: string): string | null {
    const pathSegments = value.split(/[\\/]/);
    if (pathSegments.length !== 1 || pathSegments.includes('..')) {
        return l10n.t('Project name must be a folder name without path separators or traversal.');
    }
    // following PyPI (PEP 508) rules for project names
    if (!/^([a-z_]|[a-z0-9_][a-z0-9._-]*[a-z0-9_])$/i.test(value)) {
        return l10n.t(
            'Invalid project name. Use only letters, numbers, underscores, hyphens, or periods. Must start and end with a letter or number.',
        );
    }
    if (/^[-._0-9]$/i.test(value)) {
        return l10n.t('Single-character project names cannot be a number, hyphen, or period.');
    }
    return null;
}

export class NewFlaskProject implements PythonProjectCreator {
    public readonly name = l10n.t('newFlask');
    public readonly displayName = l10n.t('Flask');
    public readonly description = l10n.t('Creates a Flask project folder in your current workspace');
    public readonly tooltip = new MarkdownString(l10n.t('Create a new Flask project'));

    constructor(
        private readonly envManagers: EnvironmentManagers,
        private readonly projectManager: PythonProjectManager,
    ) {}

    async create(options?: PythonProjectCreatorOptions): Promise<PythonProject | Uri | undefined> {
        let projectName = options?.name;
        let createVenv: boolean | undefined;
        let createCopilotInstructions: boolean | undefined;

        if (options?.quickCreate === true) {
            if (!projectName) {
                throw new Error('Project name is required in quickCreate mode.');
            }
            createVenv = true;
            createCopilotInstructions = true;
        } else {
            if (!projectName) {
                try {
                    projectName = await showInputBoxWithButtons({
                        prompt: l10n.t('What is the name of the Flask project? (e.g. my_flask_app)'),
                        ignoreFocusOut: true,
                        showBackButton: true,
                        validateInput: validateProjectName,
                    });
                } catch (ex) {
                    if (ex === QuickInputButtons.Back) {
                        await commands.executeCommand('python-envs.createNewProjectFromTemplate');
                    }
                }
                if (!projectName) {
                    return undefined;
                }
                const callback = () => {
                    return this.create(options);
                };
                createVenv = await promptForVenv(callback);
                if (createVenv === undefined) {
                    return undefined;
                }
                if (isCopilotInstalled()) {
                    createCopilotInstructions = true;
                }
            }
        }

        const validationError = validateProjectName(projectName);
        if (validationError) {
            if (options?.quickCreate === true) {
                throw new Error(validationError);
            }
            showErrorMessage(validationError);
            return undefined;
        }

        // 1. Copy template folder
        const newFlaskTemplateFolder = path.join(NEW_PROJECT_TEMPLATES_FOLDER, 'newFlaskTemplate');
        if (!(await fs.pathExists(newFlaskTemplateFolder))) {
            showErrorMessage(l10n.t('Template folder does not exist, aborting creation.'));
            traceError(`Template folder not found at: ${newFlaskTemplateFolder}`);
            return undefined;
        }

        // Check if the destination folder is provided, otherwise use the first workspace folder
        let destRoot = options?.rootUri?.fsPath;
        if (!destRoot) {
            const workspaceFolders = getWorkspaceFolders();
            if (!workspaceFolders || workspaceFolders.length === 0) {
                showErrorMessage(l10n.t('No workspace folder is open or provided, aborting creation.'));
                return undefined;
            }
            destRoot = workspaceFolders[0].uri.fsPath;
        }

        // Check if the destination folder already exists
        const projectDestinationFolder = path.join(destRoot, projectName);
        if (await fs.pathExists(projectDestinationFolder)) {
            showErrorMessage(
                l10n.t(
                    'A project folder by that name already exists, aborting creation. Please retry with a unique project name given your workspace.',
                ),
            );
            return undefined;
        }

        await fs.copy(newFlaskTemplateFolder, projectDestinationFolder);

        // 2. Replace 'project_name' in all files and file/folder names
        await replaceInFilesAndNames(projectDestinationFolder, 'project_name', projectName);

        const createdProject: PythonProject = {
            name: projectName,
            uri: Uri.file(projectDestinationFolder),
        };
        await this.projectManager.add(createdProject);

        // 3. Create virtual environment if requested
        let createdEnv: PythonEnvironment | undefined;
        if (createVenv) {
            const en = this.envManagers.getEnvironmentManager(undefined);
            if (en?.supportsQuickCreate) {
                createdEnv = await en.create(Uri.file(projectDestinationFolder), { quickCreate: true });
            } else if (!options?.quickCreate && en?.supportsCreate) {
                createdEnv = await en.create(Uri.file(projectDestinationFolder), {});
            } else {
                const venvManager = this.envManagers.managers.find(
                    (m) => m.id === VENV_MANAGER_ID || m.supportsQuickCreate,
                );
                if (venvManager) {
                    createdEnv = await venvManager.create(Uri.file(projectDestinationFolder), {
                        quickCreate: true,
                    });
                } else {
                    const action = await showErrorMessage(
                        l10n.t(
                            'A virtual environment could not be created for the new project "{0}" because your default environment manager does not support this operation and no alternative was available.',
                            projectName,
                        ),
                        l10n.t('Create custom environment'),
                    );
                    if (action === l10n.t('Create custom environment')) {
                        await commands.executeCommand('python-envs.createAny', {
                            uri: createdProject.uri,
                            selectEnvironment: true,
                        });
                        createdEnv = await this.envManagers.getEnvironment(createdProject.uri);
                    }
                }
            }
        }

        // 4. Get and set the Python environment for the project if available
        createdEnv = createdEnv || (await this.envManagers.getEnvironment(createdProject.uri));
        if (createdEnv) {
            await this.envManagers.setEnvironment(createdProject.uri, createdEnv);
        }

        // 5. Add custom GitHub Copilot instructions if applicable
        if (createCopilotInstructions) {
            const flaskInstructionsPath = path.join(
                NEW_PROJECT_TEMPLATES_FOLDER,
                'copilot-instructions-text',
                'flask-copilot-instructions.md',
            );
            await manageCopilotInstructionsFile(destRoot, flaskInstructionsPath, [
                { searchValue: '<project_name>', replaceValue: projectName },
            ]);
        }

        // 6. Update launch.json with Flask debug configuration
        const launchJsonConfig = {
            name: `Python Flask: ${projectName}`,
            type: 'debugpy',
            request: 'launch',
            module: 'flask',
            env: {
                FLASK_APP: 'app.py',
                FLASK_DEBUG: '1',
            },
            args: ['run', '--no-debugger', '--no-reload'],
            jinja: true,
        };
        await manageLaunchJsonFile(destRoot, JSON.stringify(launchJsonConfig));

        await showTextDocument(Uri.file(path.join(projectDestinationFolder, 'app.py')));

        return createdProject;
    }
}
