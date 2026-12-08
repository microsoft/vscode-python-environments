// Copyright (c) Microsoft Corporation. All rights reserved.
// Licensed under the MIT License.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { test } = require('node:test');
const { prepareSbom } = require('../scripts/prepare-sbom.cjs');

function fixture(t) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'python-api-sbom-'));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }));
    const artifactDirectory = path.join(directory, 'artifacts');
    const packageDirectory = path.join(directory, 'package');
    fs.mkdirSync(artifactDirectory);
    fs.mkdirSync(packageDirectory);
    return { directory, artifactDirectory, packageDirectory };
}

function pack(f, manifest) {
    fs.writeFileSync(path.join(f.packageDirectory, 'package.json'), JSON.stringify(manifest));
    execFileSync('tar', ['-czf', path.join(f.artifactDirectory, 'package.tgz'), '-C', f.directory, 'package']);
}

test('packed runtime lock retains dependencies without build tools or a duplicate product component', (t) => {
    const f = fixture(t);
    const manifest = {
        name: '@example/api',
        version: '1.2.3',
        dependencies: { runtime: '^1.0.0' },
        optionalDependencies: { optional: '^2.0.0' },
        peerDependencies: { peer: '^3.0.0' },
        devDependencies: { tool: '^4.0.0' },
        scripts: { postinstall: 'node -e "process.exit(1)"' },
    };
    pack(f, manifest);
    const dependency = (name, version, extra = {}) => ({
        version,
        resolved: `https://example.invalid/${name}-${version}.tgz`,
        integrity: 'sha512-Zml4dHVyZQ==',
        ...extra,
    });
    const lock = {
        name: manifest.name,
        version: manifest.version,
        lockfileVersion: 3,
        packages: {
            '': manifest,
            'node_modules/runtime': dependency('runtime', '1.0.1', { dependencies: { shared: '^1.0.0' } }),
            'node_modules/shared': dependency('shared', '1.0.2'),
            'node_modules/optional': dependency('optional', '2.0.1', { optional: true, os: ['darwin'] }),
            'node_modules/peer': dependency('peer', '3.0.1', { peer: true }),
            'node_modules/tool': dependency('tool', '4.0.1', {
                dev: true,
                dependencies: { shared: '^1.0.0' },
            }),
        },
    };
    const lockfile = path.join(f.directory, 'package-lock.json');
    fs.writeFileSync(lockfile, JSON.stringify(lock));
    const output = path.join(f.directory, 'sbom');
    assert.deepEqual(prepareSbom(f.artifactDirectory, lockfile, output, process.env.npm_execpath), manifest);
    const runtimeLock = JSON.parse(fs.readFileSync(path.join(output, 'package-lock.json')));
    assert.deepEqual(Object.keys(runtimeLock.packages).sort(), [
        '',
        'node_modules/optional',
        'node_modules/peer',
        'node_modules/runtime',
        'node_modules/shared',
    ]);
    for (const location of Object.keys(runtimeLock.packages).filter(Boolean)) {
        assert.equal(runtimeLock.packages[location].version, lock.packages[location].version);
        assert.equal(runtimeLock.packages[location].resolved, lock.packages[location].resolved);
        assert.equal(runtimeLock.packages[location].integrity, lock.packages[location].integrity);
    }
    const staged = JSON.parse(fs.readFileSync(path.join(output, 'package.json')));
    assert.equal(staged.name, undefined);
    assert.equal(staged.version, undefined);
    assert.equal(runtimeLock.name, manifest.name);
    assert.equal(runtimeLock.version, manifest.version);
    assert.equal(staged.devDependencies, undefined);
    assert.equal(staged.scripts, undefined);
    assert.deepEqual(staged.dependencies, manifest.dependencies);
    assert.deepEqual(staged.optionalDependencies, manifest.optionalDependencies);
    assert.deepEqual(staged.peerDependencies, manifest.peerDependencies);
    assert.deepEqual(runtimeLock.packages['node_modules/optional'].os, ['darwin']);
    assert.deepEqual(JSON.parse(fs.readFileSync(lockfile)), lock);
});

test('preparation rejects a packed dependency/version mismatch, bundled content, and ambiguous artifacts', (t) => {
    const f = fixture(t);
    const manifest = { name: '@example/api', version: '1.0.0', dependencies: { runtime: '^1.0.0' } };
    const lockfile = path.join(f.directory, 'package-lock.json');
    const lock = { lockfileVersion: 3, packages: { '': manifest } };
    fs.writeFileSync(lockfile, JSON.stringify(lock));
    for (const changed of [
        { ...manifest, version: '2.0.0' },
        { ...manifest, dependencies: { runtime: '^2.0.0' } },
        { ...manifest, bundledDependencies: ['runtime'] },
    ]) {
        pack(f, changed);
        assert.throws(
            () => prepareSbom(f.artifactDirectory, lockfile, path.join(f.directory, 'sbom'), process.env.npm_execpath),
            /does not match|Bundled/,
        );
    }
    fs.mkdirSync(path.join(f.packageDirectory, 'node_modules', 'embedded'), { recursive: true });
    fs.writeFileSync(path.join(f.packageDirectory, 'node_modules', 'embedded', 'index.js'), 'module.exports = {};');
    pack(f, manifest);
    assert.throws(
        () => prepareSbom(f.artifactDirectory, lockfile, path.join(f.directory, 'sbom'), process.env.npm_execpath),
        /Bundled/,
    );
    fs.copyFileSync(path.join(f.artifactDirectory, 'package.tgz'), path.join(f.artifactDirectory, 'extra.tgz'));
    assert.throws(
        () => prepareSbom(f.artifactDirectory, lockfile, path.join(f.directory, 'sbom'), process.env.npm_execpath),
        /exactly one/,
    );
});
