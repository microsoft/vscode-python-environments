import assert from 'assert';
import fsExtra from 'fs-extra';
import * as fs from 'fs-extra';
import * as os from 'os';
import * as path from 'path';
import * as sinon from 'sinon';
import { TextEditor, Uri, WorkspaceFolder } from 'vscode';
import { PythonEnvironment, PythonProject } from '../../../api';
import { NEW_PROJECT_TEMPLATES_FOLDER } from '../../../common/constants';
import * as windowApis from '../../../common/window.apis';
import * as workspaceApis from '../../../common/workspace.apis';
import * as creationHelpers from '../../../features/creators/creationHelpers';
import { NewFlaskProject } from '../../../features/creators/newFlaskProject';
import type { EnvironmentManagers } from '../../../features/envManagers';
import type { PythonProjectManager } from '../../../features/projectManager';

const TEMPLATE_FOLDER = path.join(
    __dirname,
    '..',
    '..',
    '..',
    '..',
    'files',
    'templates',
    'newFlaskTemplate',
);

suite('newFlaskTemplate / NewFlaskProject', () => {
    let tmpDir: string;
    let workspaceFolder: WorkspaceFolder;

    setup(async () => {
        tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'new-flask-test-'));
        workspaceFolder = {
            index: 0,
            name: 'test-workspace',
            uri: Uri.file(tmpDir),
        };
        sinon.stub(workspaceApis, 'getWorkspaceFolders').returns([workspaceFolder]);
    });

    teardown(async () => {
        sinon.restore();
        await fs.remove(tmpDir);
    });

    function createMockEnvManagers(env?: PythonEnvironment): EnvironmentManagers {
        return {
            managers: [],
            getEnvironmentManager: sinon.stub().returns({
                supportsQuickCreate: true,
                create: sinon.stub().resolves(env),
            }),
            getEnvironment: sinon.stub().resolves(env),
            setEnvironment: sinon.stub().resolves(),
        } as unknown as EnvironmentManagers;
    }

    function stubTemplateCopy() {
        const expectedTemplateFolder = path.resolve(path.join(NEW_PROJECT_TEMPLATES_FOLDER, 'newFlaskTemplate'));
        sinon.stub(fsExtra, 'pathExists').callsFake(async (checkedPath) => {
            return path.resolve(String(checkedPath)) === expectedTemplateFolder;
        });
        const copyStub = sinon.stub(fsExtra, 'copy').callsFake(async (_src, dest) => {
            await fs.promises.cp(TEMPLATE_FOLDER, dest, { recursive: true });
        });
        const showTextDocumentStub = sinon.stub(windowApis, 'showTextDocument').resolves({} as TextEditor);
        const instructionsStub = sinon.stub(creationHelpers, 'manageCopilotInstructionsFile').resolves();
        const launchJsonStub = sinon.stub(creationHelpers, 'manageLaunchJsonFile').resolves();
        return { copyStub, showTextDocumentStub, instructionsStub, launchJsonStub };
    }

    test('shipped template contains app.py, pyproject.toml, and tests/test_app.py', async () => {
        assert.strictEqual(await fs.pathExists(path.join(TEMPLATE_FOLDER, 'app.py')), true);
        assert.strictEqual(await fs.pathExists(path.join(TEMPLATE_FOLDER, 'pyproject.toml')), true);
        assert.strictEqual(await fs.pathExists(path.join(TEMPLATE_FOLDER, 'tests', 'test_app.py')), true);

        const pyproject = await fs.readFile(path.join(TEMPLATE_FOLDER, 'pyproject.toml'), 'utf8');
        assert.ok(pyproject.includes('"flask"'));
    });

    test('interactive project name validation rejects unsafe names and accepts valid names', async () => {
        const addStub = sinon.stub().resolves();
        const creator = new NewFlaskProject(
            createMockEnvManagers(),
            { add: addStub } as unknown as PythonProjectManager,
        );
        const promptStub = sinon.stub(windowApis, 'showInputBoxWithButtons').callsFake(async (options) => {
            const validateInput = options?.validateInput;
            assert.ok(validateInput);
            assert.strictEqual(typeof (await validateInput('../escape')), 'string');
            assert.strictEqual(typeof (await validateInput('nested/app')), 'string');
            assert.strictEqual(typeof (await validateInput('invalid name')), 'string');
            assert.strictEqual(await validateInput('my_flask_app'), null);
            return undefined;
        });

        const result = await creator.create();

        assert.strictEqual(result, undefined);
        assert.ok(promptStub.calledOnce);
        assert.strictEqual(addStub.called, false);
    });

    test('quick create rejects invalid project name without prompting', async () => {
        const addStub = sinon.stub().resolves();
        const creator = new NewFlaskProject(
            createMockEnvManagers(),
            { add: addStub } as unknown as PythonProjectManager,
        );
        const promptStub = sinon.stub(windowApis, 'showInputBoxWithButtons');

        await assert.rejects(
            creator.create({
                name: '../escape',
                quickCreate: true,
                rootUri: Uri.file(tmpDir),
            }),
            /path separators or traversal/,
        );

        assert.strictEqual(promptStub.called, false);
        assert.strictEqual(addStub.called, false);
    });

    test('quick create copies template, replaces project_name, registers project, and opens app.py', async () => {
        const rootUri = Uri.file(tmpDir);
        const projectDest = path.join(tmpDir, 'my_flask_app');
        const mockEnv = { envId: { id: 'venv-1', managerId: 'venv' } } as unknown as PythonEnvironment;
        const envManagers = createMockEnvManagers(mockEnv);
        const addStub = sinon.stub().resolves();
        const creator = new NewFlaskProject(envManagers, { add: addStub } as unknown as PythonProjectManager);
        const promptStub = sinon.stub(windowApis, 'showInputBoxWithButtons');
        const { copyStub, showTextDocumentStub, instructionsStub, launchJsonStub } = stubTemplateCopy();

        const result = await creator.create({
            name: 'my_flask_app',
            quickCreate: true,
            rootUri,
        });

        assert.ok(result);
        const createdProject = result as PythonProject;
        assert.strictEqual(createdProject.name, 'my_flask_app');
        assert.strictEqual(createdProject.uri.fsPath, Uri.file(projectDest).fsPath);
        assert.strictEqual(promptStub.called, false);
        assert.ok(copyStub.calledOnce);
        assert.ok(addStub.calledOnceWithExactly(createdProject));
        assert.ok((envManagers.setEnvironment as sinon.SinonStub).calledOnceWithExactly(createdProject.uri, mockEnv));
        assert.ok(instructionsStub.calledOnce);
        assert.ok(launchJsonStub.calledOnce);
        assert.ok(showTextDocumentStub.calledOnce);
        assert.strictEqual(
            showTextDocumentStub.firstCall.args[0].fsPath,
            Uri.file(path.join(projectDest, 'app.py')).fsPath,
        );

        const pyproject = await fs.readFile(path.join(projectDest, 'pyproject.toml'), 'utf8');
        assert.ok(pyproject.includes('name = "my_flask_app"'));
    });

    test('aborts when destination folder already exists', async () => {
        const rootUri = Uri.file(tmpDir);
        const existingFolder = path.join(tmpDir, 'existing_app');
        await fs.ensureDir(existingFolder);
        const expectedTemplateFolder = path.resolve(path.join(NEW_PROJECT_TEMPLATES_FOLDER, 'newFlaskTemplate'));

        sinon.stub(fsExtra, 'pathExists').callsFake(async (checkedPath) => {
            const resolved = path.resolve(String(checkedPath));
            return resolved === expectedTemplateFolder || resolved === path.resolve(existingFolder);
        });
        const showErrorStub = sinon.stub(windowApis, 'showErrorMessage');
        const addStub = sinon.stub().resolves();
        const creator = new NewFlaskProject(
            createMockEnvManagers(),
            { add: addStub } as unknown as PythonProjectManager,
        );

        const result = await creator.create({
            name: 'existing_app',
            quickCreate: true,
            rootUri,
        });

        assert.strictEqual(result, undefined);
        assert.ok(showErrorStub.calledOnce);
        assert.strictEqual(addStub.called, false);
    });
});
