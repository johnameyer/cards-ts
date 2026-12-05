#!/usr/bin/env node

/*
 * Checks that the packages about to be published work when installed from the registry,
 * rather than through workspace links.
 *
 * Inside the workspace every package resolves its siblings to their local source. Once published,
 * `workspace:*` becomes an exact version. If a sibling changed without being version bumped, the
 * published package then depends on an older release that lacks those changes.
 *
 * To catch this before publishing:
 * 1. Work out the versions `changeset version` would produce. On the version PR, these are the current versions.
 * 2. Pack every package whose resulting version is not yet on the registry.
 * 3. Install those tarballs in a project outside the workspace. Dependencies on versions that are
 *    already published come from the registry, and only versions about to be published come from the tarballs.
 * 4. Import each package and play a bot-only game of each game.
 *
 * Packages must be built beforehand, as packing skips the prepack scripts.
 */

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, copyFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const registry = (process.env.npm_config_registry ?? 'https://registry.npmjs.org').replace(/\/$/, '');
const keep = process.argv.includes('--keep');

const run = (command, args, options = {}) => execFileSync(command, args, { cwd: root, encoding: 'utf-8', ...options });

const readJson = path => JSON.parse(readFileSync(path, 'utf-8'));

/**
 * @returns {Map<string, string>} the version each package will be published at
 */
function plannedVersions(workDir) {
    const pending = readdirSync(join(root, '.changeset')).filter(file => file.endsWith('.md') && file !== 'README.md');
    if(!pending.length) {
        return new Map();
    }
    const output = join(workDir, 'release-plan.json');
    // changeset resolves the output path relative to the working directory
    run('pnpm', [ 'changeset', 'status', `--output=${relative(root, output)}` ], { stdio: 'inherit' });
    return new Map(readJson(output).releases.map(release => [ release.name, release.newVersion ]));
}

function publicPackages() {
    const packages = JSON.parse(run('pnpm', [ '-r', 'ls', '--json', '--depth', '-1' ]));
    return packages.filter(pkg => !pkg.private);
}

async function isPublished(name, version) {
    const response = await fetch(`${registry}/${name.replace('/', '%2f')}/${version}`);
    if(response.status === 404) {
        return false;
    }
    if(!response.ok) {
        throw new Error(`Could not check ${name}@${version} on ${registry}: ${response.status} ${response.statusText}`);
    }
    return true;
}

/**
 * Applies the planned versions to the workspace manifests while packing, so `workspace:*` resolves to them
 */
function packAll(packages, versions, tarballDir) {
    const originals = new Map(packages.map(pkg => [ pkg.path, readFileSync(join(pkg.path, 'package.json'), 'utf-8') ]));
    try {
        for(const pkg of packages) {
            const manifest = JSON.parse(originals.get(pkg.path));
            manifest.version = versions.get(pkg.name);
            writeFileSync(join(pkg.path, 'package.json'), JSON.stringify(manifest, null, 2) + '\n');
        }
        const tarballs = new Map();
        for(const pkg of packages.filter(pkg => pkg.unpublished)) {
            const output = run('pnpm', [ 'pack', '--config.ignore-scripts=true', '--pack-destination', tarballDir ], { cwd: pkg.path });
            tarballs.set(pkg.name, output.trim().split('\n').pop());
        }
        return tarballs;
    } finally {
        for(const [ path, contents ] of originals) {
            writeFileSync(join(path, 'package.json'), contents);
        }
    }
}

async function main() {
    const workDir = mkdtempSync(join(tmpdir(), 'cards-ts-verify-publish-'));
    let failed = false;
    try {
        const planned = plannedVersions(workDir);
        const packages = publicPackages();
        const versions = new Map(packages.map(pkg => [ pkg.name, planned.get(pkg.name) ?? pkg.version ]));

        for(const pkg of packages) {
            pkg.unpublished = !await isPublished(pkg.name, versions.get(pkg.name));
        }
        const toPublish = packages.filter(pkg => pkg.unpublished);
        if(!toPublish.length) {
            console.log('Nothing to publish, skipping');
            return;
        }
        console.log('Verifying ' + toPublish.map(pkg => `${pkg.name}@${versions.get(pkg.name)}`).join(', '));

        const tarballDir = join(workDir, 'tarballs');
        mkdirSync(tarballDir);
        const tarballs = packAll(packages, versions, tarballDir);

        // project outside of the workspace, using the registry for anything not about to be published
        const project = join(workDir, 'project');
        mkdirSync(project);
        const dependencies = {};
        const overrides = {};
        for(const pkg of packages) {
            const version = versions.get(pkg.name);
            if(pkg.unpublished) {
                dependencies[pkg.name] = `file:${tarballs.get(pkg.name)}`;
                // only replaces the version being published, so stale references to older versions still come from the registry
                overrides[`${pkg.name}@${version}`] = `file:${tarballs.get(pkg.name)}`;
            } else if(pkg.name === '@cards-ts/core') {
                // needed by the playable test itself
                dependencies[pkg.name] = version;
            }
        }
        writeFileSync(join(project, 'package.json'), JSON.stringify({
            name: 'verify-publish',
            private: true,
            type: 'module',
            // install with the same pnpm as the workspace, as newer versions read overrides from elsewhere
            packageManager: readJson(join(root, 'package.json')).packageManager,
            dependencies,
            pnpm: { overrides },
        }, null, 2));
        copyFileSync(join(root, 'spec', 'test.js'), join(project, 'test.js'));

        run('pnpm', [ 'install', '--ignore-workspace', '--no-frozen-lockfile', `--registry=${registry}` ], { cwd: project, stdio: 'inherit' });

        const games = readFileSync(join(root, 'games.txt'), 'utf-8').split('\n').map(game => game.trim()).filter(Boolean);
        for(const pkg of toPublish) {
            const game = games.find(game => pkg.name === `@cards-ts/${game}`);
            try {
                run('node', [ '--input-type=module', '-e', `await import('${pkg.name}')` ], { cwd: project, stdio: 'pipe' });
                if(game) {
                    const output = run('node', [ 'test.js', game ], { cwd: project, stdio: 'pipe', timeout: 5 * 60 * 1000 });
                    if(!output.includes(`${game}: completed`)) {
                        throw new Error(output);
                    }
                }
                console.log(`✓ ${pkg.name}${game ? ' (imported and played)' : ' (imported)'}`);
            } catch (e) {
                failed = true;
                console.error(`✗ ${pkg.name}\n${e.stdout || ''}${e.message}`);
            }
        }
    } finally {
        if(keep) {
            console.log(`Kept ${workDir}`);
        } else if(existsSync(workDir)) {
            rmSync(workDir, { recursive: true, force: true });
        }
    }
    if(failed) {
        console.error('Some packages would not work once published. Check that every changed package has a changeset.');
        process.exit(1);
    }
}

await main();
