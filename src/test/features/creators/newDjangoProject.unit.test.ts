import assert from 'assert';
import fsExtra from 'fs-extra';
import * as fs from 'fs-extra';
import * as os from 'os';
import * as path from 'path';
import * as sinon from 'sinon';
import { TextEditor, Uri } from 'vscode';
import { NEW_PROJECT_TEMPLATES_FOLDER } from '../../../common/constants';
import * as windowApis from '../../../common/window.apis';
import * as workspaceApis from '../../../common/workspace.apis';
import { NewDjangoProject, validateDjangoProjectName } from '../../../features/creators/newDjangoProject';
import type { PythonProjectManager } from '../../../features/projectManager';

// The compiled tests run from out/, which does not contain the bundled template
// tree, so the real template is resolved from the repository root instead.
const TEMPLATE_DIR = path.join(__dirname, '..', '..', '..', '..', 'files', 'templates', 'newDjangoTemplate');
const TEMPLATE_DIR_IN_EXTENSION = path.resolve(path.join(NEW_PROJECT_TEMPLATES_FOLDER, 'newDjangoTemplate'));

async function listFiles(root: string): Promise<string[]> {
    const found: string[] = [];
    for (const entry of await fs.readdir(root, { withFileTypes: true })) {
        const full = path.join(root, entry.name);
        if (entry.isDirectory()) {
            found.push(...(await listFiles(full)));
        } else {
            found.push(full);
        }
    }
    return found;
}

suite('NewDjangoProject', () => {
    let tmpDir: string;
    let showTextDocumentStub: sinon.SinonStub;

    setup(async () => {
        tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'new-django-test-'));
        showTextDocumentStub = sinon.stub(windowApis, 'showTextDocument').resolves({} as TextEditor);
        // Pretend the bundled template exists, and copy the real one when asked to.
        const realPathExists = fsExtra.pathExists.bind(fsExtra);
        sinon.stub(fsExtra, 'pathExists').callsFake(async (checkedPath: string) => {
            if (path.resolve(String(checkedPath)) === TEMPLATE_DIR_IN_EXTENSION) {
                return true;
            }
            return realPathExists(checkedPath);
        });
        sinon.stub(fsExtra, 'copy').callsFake(async (source: string, destination: string) => {
            assert.strictEqual(path.resolve(String(source)), TEMPLATE_DIR_IN_EXTENSION);
            await fs.promises.cp(TEMPLATE_DIR, destination, { recursive: true });
        });
    });

    teardown(async () => {
        sinon.restore();
        await fs.remove(tmpDir);
    });

    test('validateDjangoProjectName accepts identifiers and rejects names Python cannot import', () => {
        assert.strictEqual(validateDjangoProjectName('mysite'), null);
        assert.strictEqual(validateDjangoProjectName('_my_site2'), null);
        for (const bad of [
            '',
            '1site',
            'my-site',
            'my.site',
            'my site',
            'django',
            'test',
            'class',
            'None',
            'django_secret_key',
        ]) {
            assert.notStrictEqual(validateDjangoProjectName(bad), null, `"${bad}" should be rejected`);
        }
    });

    test('shipped template has the Django entry points and no leftover project name in file names', async () => {
        const files = (await listFiles(TEMPLATE_DIR)).map((file) => path.relative(TEMPLATE_DIR, file).split(path.sep));
        const joined = files.map((parts) => parts.join('/'));
        for (const expected of [
            'manage.py',
            'requirements.txt',
            'project_name/__init__.py',
            'project_name/asgi.py',
            'project_name/settings.py',
            'project_name/urls.py',
            'project_name/wsgi.py',
        ]) {
            assert.ok(joined.includes(expected), `template is missing ${expected}`);
        }
    });

    test('creates the project, names the package and generates a secret key', async () => {
        const addStub = sinon.stub().resolves();
        const creator = new NewDjangoProject({ add: addStub } as unknown as PythonProjectManager);

        const result = await creator.create({ name: 'mysite', rootUri: Uri.file(tmpDir), quickCreate: true });

        const projectFolder = path.join(tmpDir, 'mysite_project');
        assert.ok(result);
        assert.ok('uri' in result);
        assert.strictEqual(result.name, 'mysite');
        assert.strictEqual(result.uri.scheme, 'file');
        assert.strictEqual(result.uri.fsPath, Uri.file(projectFolder).fsPath);
        assert.ok(addStub.calledOnceWithExactly(result));
        assert.ok(await fs.pathExists(path.join(projectFolder, 'manage.py')));
        assert.ok(await fs.pathExists(path.join(projectFolder, 'mysite', 'settings.py')));
        assert.ok(!(await fs.pathExists(path.join(projectFolder, 'project_name'))));

        for (const file of await listFiles(projectFolder)) {
            const content = await fs.readFile(file, 'utf8');
            assert.ok(!content.includes('project_name'), `${file} still contains project_name`);
            assert.ok(!content.includes('django_secret_key'), `${file} still contains the key placeholder`);
        }
        const settings = await fs.readFile(path.join(projectFolder, 'mysite', 'settings.py'), 'utf8');
        assert.match(settings, /SECRET_KEY = "django-insecure-[0-9a-f]{50}"/);
        assert.match(settings, /ROOT_URLCONF = "mysite\.urls"/);
        const manage = await fs.readFile(path.join(projectFolder, 'manage.py'), 'utf8');
        assert.ok(manage.includes('"mysite.settings"'));
        assert.ok(showTextDocumentStub.calledOnce);
    });

    test('each project gets its own secret key', async () => {
        const creator = new NewDjangoProject({ add: sinon.stub().resolves() } as unknown as PythonProjectManager);
        await creator.create({ name: 'first', rootUri: Uri.file(tmpDir), quickCreate: true });
        await creator.create({ name: 'second', rootUri: Uri.file(tmpDir), quickCreate: true });

        const keyOf = async (name: string) =>
            /SECRET_KEY = "([^"]+)"/.exec(
                await fs.readFile(path.join(tmpDir, `${name}_project`, name, 'settings.py'), 'utf8'),
            )?.[1];
        const [first, second] = [await keyOf('first'), await keyOf('second')];
        assert.ok(first && second);
        assert.notStrictEqual(first, second);
    });

    test('quickCreate without a name throws, and an invalid name throws without creating anything', async () => {
        const addStub = sinon.stub().resolves();
        const creator = new NewDjangoProject({ add: addStub } as unknown as PythonProjectManager);

        await assert.rejects(
            creator.create({ name: '', rootUri: Uri.file(tmpDir), quickCreate: true }),
            /name is required/,
        );
        await assert.rejects(
            creator.create({ name: 'my-site', rootUri: Uri.file(tmpDir), quickCreate: true }),
            /Invalid project name/,
        );
        assert.ok(addStub.notCalled);
        assert.deepStrictEqual(await fs.readdir(tmpDir), []);
    });

    test('does not overwrite an existing project folder', async () => {
        const showErrorMessageStub = sinon.stub(windowApis, 'showErrorMessage');
        const addStub = sinon.stub().resolves();
        await fs.ensureDir(path.join(tmpDir, 'mysite_project'));
        const creator = new NewDjangoProject({ add: addStub } as unknown as PythonProjectManager);

        const result = await creator.create({ name: 'mysite', rootUri: Uri.file(tmpDir), quickCreate: true });

        assert.strictEqual(result, undefined);
        assert.ok(addStub.notCalled);
        assert.ok(showErrorMessageStub.calledOnce);
        assert.match(String(showErrorMessageStub.firstCall.args[0]), /already exists/);
        assert.deepStrictEqual(await fs.readdir(path.join(tmpDir, 'mysite_project')), []);
    });

    test('removes the half-created folder and rethrows when registering the project fails', async () => {
        const addStub = sinon.stub().rejects(new Error('cannot register'));
        const creator = new NewDjangoProject({ add: addStub } as unknown as PythonProjectManager);

        await assert.rejects(
            creator.create({ name: 'mysite', rootUri: Uri.file(tmpDir), quickCreate: true }),
            /cannot register/,
        );

        assert.ok(!(await fs.pathExists(path.join(tmpDir, 'mysite_project'))));
        assert.ok(showTextDocumentStub.notCalled);
    });

    test('falls back to the first workspace folder and prompts for the name when none is given', async () => {
        sinon.stub(workspaceApis, 'getWorkspaceFolders').returns([{ index: 0, name: 'ws', uri: Uri.file(tmpDir) }]);
        const promptStub = sinon.stub(windowApis, 'showInputBoxWithButtons').resolves('prompted');
        const addStub = sinon.stub().resolves();
        const creator = new NewDjangoProject({ add: addStub } as unknown as PythonProjectManager);

        const result = await creator.create({ name: '', rootUri: undefined as unknown as Uri });

        assert.ok(promptStub.calledOnce);
        const validateInput = promptStub.firstCall.args[0]?.validateInput;
        assert.ok(validateInput);
        assert.notStrictEqual(validateInput('1bad'), null);
        assert.ok(result);
        assert.ok('uri' in result);
        assert.strictEqual(result.name, 'prompted');
        assert.strictEqual(result.uri.scheme, 'file');
        assert.strictEqual(result.uri.fsPath, Uri.file(path.join(tmpDir, 'prompted_project')).fsPath);
        assert.ok(await fs.pathExists(path.join(tmpDir, 'prompted_project', 'prompted', 'urls.py')));
    });

    test('returns undefined when the name prompt is dismissed', async () => {
        sinon.stub(windowApis, 'showInputBoxWithButtons').resolves(undefined);
        const addStub = sinon.stub().resolves();
        const creator = new NewDjangoProject({ add: addStub } as unknown as PythonProjectManager);

        assert.strictEqual(await creator.create({ name: '', rootUri: Uri.file(tmpDir) }), undefined);
        assert.ok(addStub.notCalled);
    });
});
