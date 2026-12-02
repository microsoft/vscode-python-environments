import assert from 'node:assert';
import path from 'node:path';
import { isSameInterpreter } from '../../../managers/common/utils';
import { createMockPythonEnvironment } from '../../mocks/pythonEnvironment';

suite('isSameInterpreter', () => {
    const envPath = path.join('project', '.venv');

    test('treats a rediscovered environment with a new id as the same interpreter', () => {
        const first = createMockPythonEnvironment({ envPath, id: 'first-id' });
        const second = createMockPythonEnvironment({ envPath, id: 'second-id' });

        assert.strictEqual(isSameInterpreter(first, second), true);
    });

    test('distinguishes a different path, version or manager', () => {
        const env = createMockPythonEnvironment({ envPath });

        assert.strictEqual(
            isSameInterpreter(env, createMockPythonEnvironment({ envPath: path.join('other', '.venv') })),
            false,
        );
        assert.strictEqual(isSameInterpreter(env, createMockPythonEnvironment({ envPath, version: '3.13.0' })), false);
        assert.strictEqual(
            isSameInterpreter(env, createMockPythonEnvironment({ envPath, managerId: 'ms-python.python:venv' })),
            false,
        );
    });

    test('handles undefined', () => {
        const env = createMockPythonEnvironment({ envPath });

        assert.strictEqual(isSameInterpreter(undefined, undefined), true);
        assert.strictEqual(isSameInterpreter(undefined, env), false);
        assert.strictEqual(isSameInterpreter(env, undefined), false);
    });
});
