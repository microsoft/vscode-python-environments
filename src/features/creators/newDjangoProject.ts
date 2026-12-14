import * as crypto from 'crypto';
import * as fs from 'fs-extra';
import * as path from 'path';
import { commands, l10n, MarkdownString, QuickInputButtons, Uri } from 'vscode';
import { PythonProject, PythonProjectCreator, PythonProjectCreatorOptions } from '../../api';
import { NEW_PROJECT_TEMPLATES_FOLDER } from '../../common/constants';
import { traceError } from '../../common/logging';
import { showErrorMessage, showInputBoxWithButtons, showTextDocument } from '../../common/window.apis';
import { getWorkspaceFolders } from '../../common/workspace.apis';
import type { PythonProjectManager } from '../projectManager';
import { replaceInFilesAndNames } from './creationHelpers';

// Names that cannot be used for the inner Django package: Python keywords would
// not import, 'django' or 'test' would shadow modules Django itself uses, and
// 'django_secret_key' is the placeholder the template fills with a generated key.
const RESERVED_DJANGO_PROJECT_NAMES = new Set([
    'django',
    'django_secret_key',
    'test',
    'False',
    'None',
    'True',
    'and',
    'as',
    'assert',
    'async',
    'await',
    'break',
    'class',
    'continue',
    'def',
    'del',
    'elif',
    'else',
    'except',
    'finally',
    'for',
    'from',
    'global',
    'if',
    'import',
    'in',
    'is',
    'lambda',
    'nonlocal',
    'not',
    'or',
    'pass',
    'raise',
    'return',
    'try',
    'while',
    'with',
    'yield',
]);

export function validateDjangoProjectName(value: string): string | null {
    // The name becomes an importable Python package, so it must be a plain identifier.
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(value)) {
        return l10n.t(
            'Invalid project name. Use only letters, numbers, and underscores, and do not start with a number.',
        );
    }
    if (RESERVED_DJANGO_PROJECT_NAMES.has(value)) {
        return l10n.t('"{0}" cannot be used as a Django project name because it conflicts with a Python name.', value);
    }
    return null;
}

export class NewDjangoProject implements PythonProjectCreator {
    public readonly name = l10n.t('newDjango');
    public readonly displayName = l10n.t('Django');
    public readonly description = l10n.t('Creates a Django project folder in your current workspace');
    public readonly tooltip = new MarkdownString(l10n.t('Create a new Django project'));

    constructor(private readonly projectManager: PythonProjectManager) {}

    async create(options?: PythonProjectCreatorOptions): Promise<PythonProject | Uri | undefined> {
        let projectName = options?.name;
        if (!projectName) {
            if (options?.quickCreate === true) {
                throw new Error('Project name is required in quickCreate mode.');
            }
            try {
                projectName = await showInputBoxWithButtons({
                    prompt: l10n.t('What is the name of the Django project? (e.g. mysite)'),
                    ignoreFocusOut: true,
                    showBackButton: true,
                    validateInput: validateDjangoProjectName,
                });
            } catch (ex) {
                if (ex === QuickInputButtons.Back) {
                    await commands.executeCommand('python-envs.createNewProjectFromTemplate');
                }
            }
            if (!projectName) {
                return undefined;
            }
        }
        const validationError = validateDjangoProjectName(projectName);
        if (validationError) {
            if (options?.quickCreate === true) {
                throw new Error(validationError);
            }
            showErrorMessage(validationError);
            return undefined;
        }

        // 1. Check the template and the destination
        const templateFolder = path.join(NEW_PROJECT_TEMPLATES_FOLDER, 'newDjangoTemplate');
        if (!(await fs.pathExists(templateFolder))) {
            showErrorMessage(l10n.t('Template folder does not exist, aborting creation.'));
            traceError(`Template folder not found at: ${templateFolder}`);
            return undefined;
        }

        let destRoot = options?.rootUri?.fsPath;
        if (!destRoot) {
            const workspaceFolders = getWorkspaceFolders();
            if (!workspaceFolders || workspaceFolders.length === 0) {
                showErrorMessage(l10n.t('No workspace folder is open or provided, aborting creation.'));
                return undefined;
            }
            destRoot = workspaceFolders[0].uri.fsPath;
        }

        const projectDestinationFolder = path.join(destRoot, `${projectName}_project`);
        if (await fs.pathExists(projectDestinationFolder)) {
            showErrorMessage(
                l10n.t(
                    'A project folder by that name already exists, aborting creation. Please retry with a unique project name given your workspace.',
                ),
            );
            return undefined;
        }

        // 2. Copy the template and fill in the project name and a fresh secret key
        const createdProject: PythonProject = {
            name: projectName,
            uri: Uri.file(projectDestinationFolder),
        };
        try {
            await fs.copy(templateFolder, projectDestinationFolder);
            await replaceInFilesAndNames(projectDestinationFolder, 'project_name', projectName);
            // Hex only, so the key is safe to use as a regular expression replacement value.
            const secretKey = `django-insecure-${crypto.randomBytes(25).toString('hex')}`;
            await replaceInFilesAndNames(projectDestinationFolder, 'django_secret_key', secretKey);
            await this.projectManager.add(createdProject);
        } catch (creationError) {
            try {
                await fs.remove(projectDestinationFolder);
            } catch (rollbackError) {
                traceError('Failed to delete the new Django project after creation failed:', rollbackError);
            }
            throw creationError;
        }

        await showTextDocument(Uri.file(path.join(projectDestinationFolder, 'manage.py')));

        return createdProject;
    }
}
