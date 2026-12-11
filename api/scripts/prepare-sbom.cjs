// Copyright (c) Microsoft Corporation. All rights reserved.
// Licensed under the MIT License.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { parseArgs } = require('node:util');

/**
 * Stages dependency declarations and the packed package's exact runtime lock graph for component detection.
 * The output directory must be empty; npm only operates offline and never executes package scripts.
 */
function prepareSbom(artifactDirectory, lockfilePath, outputDirectory, npmCli) {
    assert.ok(npmCli, 'Run SBOM preparation through npm so npm_execpath is available.');
    const tarballs = fs.readdirSync(artifactDirectory).filter((entry) => entry.endsWith('.tgz'));
    assert.equal(tarballs.length, 1, 'Expected exactly one packed npm artifact.');
    const artifact = path.resolve(artifactDirectory, tarballs[0]);
    const entries = execFileSync('tar', ['-tzf', artifact], { encoding: 'utf8' }).split(/\r?\n/);
    assert.ok(
        !entries.some((entry) => entry.startsWith('package/node_modules/')),
        'Bundled dependencies need explicit SBOM handling.',
    );
    const manifest = JSON.parse(
        execFileSync('tar', ['-xOf', artifact, 'package/package.json'], { encoding: 'utf8' }),
    );
    assert.ok(
        !manifest.bundledDependencies && !manifest.bundleDependencies && !manifest.workspaces,
        'Bundled and workspace dependencies need explicit SBOM handling.',
    );
    const lock = JSON.parse(fs.readFileSync(lockfilePath, 'utf8'));
    assert.equal(lock.lockfileVersion, 3, 'SBOM preparation requires an npm v3 lockfile.');
    const root = lock.packages[''];
    for (const field of [
        'name',
        'version',
        'dependencies',
        'optionalDependencies',
        'peerDependencies',
        'peerDependenciesMeta',
    ]) {
        assert.deepEqual(root[field], manifest[field], `Packed ${field} does not match the API lockfile.`);
    }
    assert.ok(
        Object.values(lock.packages).every((entry) => !entry.link),
        'Linked dependencies need explicit SBOM handling.',
    );
    fs.mkdirSync(outputDirectory, { recursive: true });
    assert.equal(fs.readdirSync(outputDirectory).length, 0, 'SBOM component directory must be empty.');
    const runtimeManifest = { ...manifest };
    delete runtimeManifest.devDependencies;
    delete runtimeManifest.scripts;
    fs.writeFileSync(path.join(outputDirectory, 'package.json'), JSON.stringify(runtimeManifest, null, 2));
    fs.copyFileSync(lockfilePath, path.join(outputDirectory, 'package-lock.json'));

    const npm = (args) =>
        execFileSync(process.execPath, [npmCli, ...args, '--offline', '--ignore-scripts', '--no-audit', '--no-fund'], {
            cwd: outputDirectory,
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'inherit'],
        });
    npm(['prune', '--package-lock-only', '--omit=dev', '--include=optional', '--include=peer']);
    const runtimeLock = JSON.parse(fs.readFileSync(path.join(outputDirectory, 'package-lock.json'), 'utf8'));
    // npm's dev flag marks strictly development-only entries, including when a runtime dependency is shared.
    const runtimeLocations = Object.keys(lock.packages).filter((location) => !lock.packages[location].dev);
    assert.deepEqual(
        Object.keys(runtimeLock.packages).sort(),
        runtimeLocations.sort(),
        'Runtime dependency inventory changed while preparing the SBOM.',
    );
    for (const [location, entry] of Object.entries(runtimeLock.packages)) {
        if (!location) {
            continue;
        }
        for (const field of [
            'name',
            'version',
            'resolved',
            'integrity',
            'dependencies',
            'optionalDependencies',
            'peerDependencies',
            'peerDependenciesMeta',
        ]) {
            assert.deepEqual(
                entry[field],
                lock.packages[location]?.[field],
                `Locked ${field} changed for ${location}.`,
            );
        }
    }
    // Validate the full retained graph, without omit selectors that can hide shared transitive dependencies.
    npm(['sbom', '--package-lock-only', '--sbom-format=spdx', '--include=dev', '--include=optional', '--include=peer']);
    // The npm manifest detector registers name/version as another component; the lockfile detector only needs declarations.
    delete runtimeManifest.name;
    delete runtimeManifest.version;
    fs.writeFileSync(path.join(outputDirectory, 'package.json'), JSON.stringify(runtimeManifest, null, 2));
    return manifest;
}

function main() {
    const { values } = parseArgs({
        options: {
            'artifact-directory': { type: 'string' },
            'output-directory': { type: 'string' },
        },
    });
    assert.ok(values['artifact-directory'] && values['output-directory'], 'Specify artifact and output directories.');
    const manifest = prepareSbom(
        values['artifact-directory'],
        path.resolve(__dirname, '..', 'package-lock.json'),
        values['output-directory'],
        process.env.npm_execpath,
    );
    for (const [name, value] of [
        ['NpmSbomPackageName', manifest.name],
        ['NpmSbomPackageVersion', manifest.version],
    ]) {
        const escaped = value.replaceAll('%', '%AZP25').replaceAll('\r', '%0D').replaceAll('\n', '%0A');
        process.stdout.write(`##vso[task.setvariable variable=${name}]${escaped}\n`);
    }
    process.stdout.write(`Prepared runtime SBOM inputs for ${manifest.name}@${manifest.version}.\n`);
}

module.exports = { prepareSbom };

if (require.main === module) {
    try {
        main();
    } catch (error) {
        process.stderr.write(`${error.message}\n`);
        process.exitCode = 1;
    }
}
