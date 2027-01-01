import * as assert from 'assert';
import * as sinon from 'sinon';
import { TextEditor, Uri } from 'vscode';
import { PythonEnvironment, PythonEnvironmentApi } from '../../../api';
import * as windowApis from '../../../common/window.apis';
import { EnvManagerView } from '../../../features/views/envManagersView';
import { ProjectView } from '../../../features/views/projectView';
import { updateViewsAndStatus } from '../../../features/views/revealHandler';

suite('Interpreter status', () => {
    teardown(() => sinon.restore());

    test('a slow lookup for the previous project cannot replace the active interpreter', async () => {
        const editor = (path: string) => ({ document: { uri: Uri.file(path), languageId: 'python' } }) as TextEditor;
        const activeEditor = sinon.stub(windowApis, 'activeTextEditor').returns(editor('/first/app.py'));
        const status = { show: sinon.spy(), hide: sinon.spy(), dispose: sinon.stub() };
        const projects = { updateProject: sinon.stub(), reveal: sinon.stub() } as unknown as ProjectView;
        const reveal = sinon.spy();
        const managers = { reveal } as unknown as EnvManagerView;
        const first = { displayName: 'Python 3.15' } as PythonEnvironment;
        const second = { displayName: 'Python 3.11' } as PythonEnvironment;
        let finishFirst!: (env: PythonEnvironment) => void;
        const pending = new Promise<PythonEnvironment>((resolve) => {
            finishFirst = resolve;
        });
        const getEnvironment = sinon.stub();
        getEnvironment.onFirstCall().returns(pending);
        getEnvironment.onSecondCall().resolves(second);
        const api = { getEnvironment } as unknown as PythonEnvironmentApi;
        const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

        updateViewsAndStatus(status, projects, managers, api);
        await flush();
        activeEditor.returns(editor('/second/app.py'));
        updateViewsAndStatus(status, projects, managers, api);
        await flush();
        finishFirst(first);
        await flush();

        assert.deepStrictEqual(status.show.args, [[second]]);
        assert.deepStrictEqual(reveal.args, [[second]]);
    });
});
