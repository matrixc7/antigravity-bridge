import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { describe, it } from 'node:test';
import {
  ASAR_TARGET,
  asarEntryText,
  auditHookInstallation,
  auditRootOwnedChain,
  buildPacmanHookText,
  collectOwnershipTargets,
  computeIntegrity,
  ENV_VAR,
  findMissingAncestors,
  makeAsarPaths,
  pairsWithEntryLevel,
  pairsWithExact,
  patchAsarBuffer,
  PatchError,
  readAsar,
  reclaimBackupOwnership,
  repack,
  resolveUserAccount,
  runPacmanHook,
  runPatchOrSync,
  runRestore,
  runSelfTest,
  runVerify,
  sha256,
  UIPATCH_ENV_VAR,
  UIPATCH_TARGET,
  verifyEntryIntegrity,
} from '../src/asar.mjs';

const STOCK_LS_DEFAULTS = `"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.LS_CLOUD_CODE_ENDPOINT = exports.LS_API_SERVER_URL = void 0;
exports.baseLsArgs = baseLsArgs;
exports.LS_API_SERVER_URL = 'https://generativelanguage.googleapis.com';
exports.LS_CLOUD_CODE_ENDPOINT = 'https://daily-cloudcode-pa.googleapis.com';
function baseLsArgs(opts) {
    return [
        '--standalone',
        '--api_server_url',
        exports.LS_API_SERVER_URL,
        '--cloud_code_endpoint',
        exports.LS_CLOUD_CODE_ENDPOINT,
    ];
}
`;

const STOCK_LANGUAGE_SERVER = `"use strict";
function args() {
    const args = [
            '--enable_sidecars',
        ];
    return args;
}
`;

function buildSyntheticAsar(filesMap) {
  const payloads = [];
  let offset = 0;
  const root = { files: {} };

  for (const [relPath, content] of Object.entries(filesMap)) {
    const buf = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
    const parts = relPath.split('/');
    let cur = root;
    for (let i = 0; i < parts.length - 1; i += 1) {
      cur.files[parts[i]] ??= { files: {} };
      cur = cur.files[parts[i]];
    }
    cur.files[parts.at(-1)] = {
      size: buf.length,
      offset: String(offset),
      integrity: computeIntegrity(buf),
    };
    payloads.push(buf);
    offset += buf.length;
  }

  const json = Buffer.from(JSON.stringify(root), 'utf8');
  const dataOffset = (16 + json.length + 3) & ~3;
  const head = Buffer.alloc(dataOffset);
  head.writeUInt32LE(4, 0);
  head.writeUInt32LE(dataOffset - 8, 4);
  head.writeUInt32LE(dataOffset - 12, 8);
  head.writeUInt32LE(json.length, 12);
  json.copy(head, 16);
  return Buffer.concat([head, ...payloads]);
}

describe('ASAR append-only patcher, lifecycle, layering & root audit', () => {
  it('guarantees byte-identical empty repack and executes patched baseLsArgs inertly/dynamically', () => {
    const stock = buildSyntheticAsar({
      [ASAR_TARGET]: STOCK_LS_DEFAULTS,
      [UIPATCH_TARGET]: STOCK_LANGUAGE_SERVER,
      'package.json': '{"name":"antigravity"}',
    });

    const parsed = readAsar(stock);
    assert.equal(sha256(repack(parsed, new Map())), sha256(stock));

    const { buf: patched, changed } = patchAsarBuffer(stock);
    assert.equal(changed, true);
    const patchedAsar = readAsar(patched);
    verifyEntryIntegrity(patchedAsar, ASAR_TARGET);
    // Untouched entry offset must remain completely unchanged!
    assert.equal(
      patchedAsar.header.files.dist.files['languageServer.js'].offset,
      parsed.header.files.dist.files['languageServer.js'].offset
    );

    // Execute patched dist/lsDefaults.js in isolated vm context to prove inertness & env passthrough
    const patchedSrc = asarEntryText(patchedAsar, ASAR_TARGET);
    const runWithEnv = (val) => {
      const exportsObj = {};
      const sandbox = { exports: exportsObj, process: { env: val === undefined ? {} : { [ENV_VAR]: val } } };
      vm.runInNewContext(patchedSrc, sandbox);
      return exportsObj.baseLsArgs({});
    };

    assert.equal(runWithEnv(undefined).at(-1), 'https://daily-cloudcode-pa.googleapis.com');
    assert.equal(runWithEnv('   ').at(-1), 'https://daily-cloudcode-pa.googleapis.com');
    assert.equal(runWithEnv('http://127.0.0.1:18425').at(-1), 'http://127.0.0.1:18425');
    assert.equal(runWithEnv('  http://127.0.0.1:18425  ').at(-1), 'http://127.0.0.1:18425');

    // Second patch is idempotent
    const second = patchAsarBuffer(patched);
    assert.equal(second.changed, false);
    assert.equal(sha256(second.buf), sha256(patched));
  });

  it('supports dry-run zero writes, patch -> verify -> restore exact round-trip & layered coexistence', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-bridge-asar-'));
    try {
      const installDir = path.join(tmpDir, 'Antigravity');
      const resourcesDir = path.join(installDir, 'resources');
      const backupDir = path.join(tmpDir, 'backup');
      fs.mkdirSync(resourcesDir, { recursive: true });

      const stock = buildSyntheticAsar({
        [ASAR_TARGET]: STOCK_LS_DEFAULTS,
        [UIPATCH_TARGET]: STOCK_LANGUAGE_SERVER,
      });
      const stockSha = sha256(stock);
      const asarPath = path.join(resourcesDir, 'app.asar');
      fs.writeFileSync(asarPath, stock);

      const logs = [];
      const out = (line) => logs.push(line);

      // 1. self-test (read-only)
      assert.equal(runSelfTest({ installDir, backupDir }, { out }), 0);
      assert.equal(fs.existsSync(backupDir), false);
      assert.equal(sha256(fs.readFileSync(asarPath)), stockSha);

      // 2. patch --dry-run (writes 0 files)
      assert.equal(runPatchOrSync({ installDir, backupDir, dryRun: true }, { mode: 'patch', out }), 0);
      assert.equal(fs.existsSync(backupDir), false);
      assert.equal(sha256(fs.readFileSync(asarPath)), stockSha);

      // 3. Real patch + verify
      assert.equal(runPatchOrSync({ installDir, backupDir }, { mode: 'patch', out }), 0);
      assert.equal(fs.statSync(backupDir).mode & 0o777, 0o700);
      assert.equal(fs.statSync(path.join(backupDir, 'app.asar.orig')).mode & 0o777, 0o600);
      assert.equal(runVerify({ installDir, backupDir }, { out }), 0);

      // 4. Simulate downstream 99-antigravity-uipatch.hook appending dist/languageServer.js
      const bridgePatched = fs.readFileSync(asarPath);
      const uipatchModifiedLs = STOCK_LANGUAGE_SERVER.replace(
        "            '--enable_sidecars',\n        ];",
        `            '--enable_sidecars',\n        ];\n        if (process.env.${UIPATCH_ENV_VAR}) {}`
      );
      const layered = repack(readAsar(bridgePatched), new Map([[UIPATCH_TARGET, Buffer.from(uipatchModifiedLs)]]));
      fs.writeFileSync(asarPath, layered);

      assert.equal(pairsWithExact(stock, layered), false);
      assert.equal(pairsWithEntryLevel(stock, layered), true);
      // bridge verify MUST STILL PASS (exit 0, entry-level healthy!)
      assert.equal(runVerify({ installDir, backupDir }, { out }), 0);

      // Out-of-order bridge restore while uipatch is still stacked MUST fail safely!
      assert.throws(
        () => runRestore({ installDir, backupDir }, { out }),
        /Restore antigravity-uipatch first/
      );

      // 5. Reverse uninstall: restore uipatch first -> bridge-patched -> bridge restore -> exact stock SHA!
      fs.writeFileSync(asarPath, bridgePatched);
      assert.equal(runRestore({ installDir, backupDir, dryRun: true }, { out }), 0);
      assert.equal(sha256(fs.readFileSync(asarPath)), sha256(bridgePatched));
      assert.equal(runRestore({ installDir, backupDir }, { out }), 0);
      assert.equal(sha256(fs.readFileSync(asarPath)), stockSha);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('rejects non-root ownership and symlinks in auditRootOwnedChain / auditHookInstallation and refuses uid 0 in pacman-hook', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-bridge-audit-'));
    try {
      const fakeRoot = path.join(tmpDir, 'pkg');
      fs.mkdirSync(path.join(fakeRoot, 'bin'), { recursive: true });
      fs.mkdirSync(path.join(fakeRoot, 'src'), { recursive: true });
      const script = path.join(fakeRoot, 'bin', 'antigravity-bridge.mjs');
      fs.writeFileSync(script, '#!/usr/bin/env node\n', 'utf8');

      // Owned by current non-root user -> must fail root chain audit
      const auditNonRoot = auditRootOwnedChain(script);
      assert.equal(auditNonRoot.ok, false);

      // Symlink in lexical path -> must be rejected as symbolic link
      const linkPath = path.join(tmpDir, 'link-bin');
      fs.symlinkSync(path.join(fakeRoot, 'bin'), linkPath);
      const auditSym = auditRootOwnedChain(path.join(linkPath, 'antigravity-bridge.mjs'));
      assert.equal(auditSym.ok, false);
      assert.equal(auditSym.reason, 'symbolic link');

      // auditHookInstallation also fails on non-root package and on root-owned file missing src/asar.mjs
      assert.equal(auditHookInstallation(script).ok, false);
      if (fs.existsSync('/usr/bin/env') && auditRootOwnedChain('/usr/bin/env').ok) {
        const incompleteAudit = auditHookInstallation('/usr/bin/env');
        assert.equal(incompleteAudit.ok, false);
        assert.match(incompleteAudit.reason || '', /missing/);
      }

      // pacman-hook refuses root / 0
      assert.throws(() => runPacmanHook({ user: 'root' }), PatchError);
      assert.throws(() => runPacmanHook({ user: '0' }), PatchError);

      // pacman-hook prints valid 98 hook when --write is omitted
      let printed = '';
      const currentUser = os.userInfo().username;
      if (process.getuid?.() !== 0) {
        const code = runPacmanHook(
          { user: currentUser, scriptPath: '/usr/local/lib/antigravity-bridge/bin/antigravity-bridge.mjs' },
          { stdout: { write: (s) => { printed += s; } } }
        );
        assert.equal(code, 0);
        assert.match(printed, /Target = opt\/Antigravity\/resources\/app\.asar/);
        assert.match(printed, /sync --user/);
      }

      // buildPacmanHookText rejects whitespace/newlines (libalpm Exec= splitting / INI injection)
      assert.throws(
        () => buildPacmanHookText({ scriptPath: '/usr/local/lib/my bridge/bin/antigravity-bridge.mjs', canonicalUser: 'alice' }),
        PatchError
      );
      assert.throws(
        () => buildPacmanHookText({ scriptPath: '/usr/local/lib/x\nExec = /bin/sh', canonicalUser: 'alice' }),
        PatchError
      );
      // buildPacmanHookText honors custom --install-dir
      const customHook = buildPacmanHookText({
        scriptPath: '/usr/local/lib/antigravity-bridge/bin/antigravity-bridge.mjs',
        canonicalUser: 'alice',
        installDir: '/opt/CustomAgy',
      });
      assert.match(customHook, /Target = opt\/CustomAgy\/resources\/app\.asar/);
      assert.match(customHook, /--install-dir \/opt\/CustomAgy/);

      // Parent data directory reclamation collects newly created ancestors under user home
      const fakeHome = path.join(tmpDir, 'alice-home');
      fs.mkdirSync(fakeHome, { recursive: true });
      const nestedBackup = path.join(fakeHome, '.local', 'share', 'antigravity-bridge', 'backup');
      const missing = findMissingAncestors(nestedBackup);
      assert.deepEqual(missing, [
        path.join(fakeHome, '.local'),
        path.join(fakeHome, '.local', 'share'),
        path.join(fakeHome, '.local', 'share', 'antigravity-bridge'),
        nestedBackup,
      ]);
      fs.mkdirSync(nestedBackup, { recursive: true });
      const targets = collectOwnershipTargets(
        { account: { user: 'alice', uid: 1000, gid: 1000, home: fakeHome }, backupDir: nestedBackup },
        missing
      );
      assert.ok(targets.parentTargets.includes(path.join(fakeHome, '.local', 'share', 'antigravity-bridge')));
      assert.equal(targets.recursiveTarget, nestedBackup);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('resolves SUDO_USER automatically under uid 0 and refuses bare root even when HOME is not /root', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-bridge-user-'));
    try {
      const aliceHome = path.join(tmpDir, 'home', 'alice');
      const bobHome = path.join(tmpDir, 'home', 'bob');
      fs.mkdirSync(aliceHome, { recursive: true });
      fs.mkdirSync(bobHome, { recursive: true });

      const fakePasswd = new Map([
        ['alice', `alice:x:1000:1000:Alice:${aliceHome}:/bin/bash`],
        ['bob', `bob:x:1001:1001:Bob:${bobHome}:/bin/bash`],
        ['root', 'root:x:0:0:root:/root:/bin/bash'],
        ['0', 'root:x:0:0:root:/root:/bin/bash'],
      ]);
      const lookupPasswd = (user) => {
        if (!fakePasswd.has(user)) throw new Error(`no such user: ${user}`);
        return fakePasswd.get(user);
      };

      // 1. uid 0 with preserved non-/root HOME and no target user MUST fail (exitCode 2)
      assert.throws(
        () => resolveUserAccount(undefined, { uid: 0, env: {}, homedir: aliceHome, lookupPasswd }),
        (err) => err instanceof PatchError && err.exitCode === 2
      );
      assert.throws(
        () => makeAsarPaths({}, { uid: 0, env: {}, homedir: aliceHome, lookupPasswd }),
        (err) => err instanceof PatchError && err.exitCode === 2
      );

      // 2. uid 0 with SUDO_USER pointing to root / 0 / whitespace MUST fail even with non-/root HOME
      for (const badSudoUser of ['root', '0', '   ']) {
        assert.throws(
          () =>
            makeAsarPaths(
              {},
              { uid: 0, env: { SUDO_USER: badSudoUser }, homedir: aliceHome, lookupPasswd }
            ),
          (err) => err instanceof PatchError && err.exitCode === 2
        );
      }

      // 3. uid 0 without --user / AGY_TARGET_USER automatically falls back to non-root SUDO_USER
      const sudoPaths = makeAsarPaths(
        {},
        { uid: 0, env: { SUDO_USER: 'alice' }, homedir: aliceHome, lookupPasswd }
      );
      assert.deepEqual(sudoPaths.account, {
        user: 'alice',
        uid: 1000,
        gid: 1000,
        home: aliceHome,
      });
      assert.equal(sudoPaths.backupDir, path.join(aliceHome, '.local', 'share', 'antigravity-bridge', 'backup'));

      // 4. Precedence: --user > AGY_TARGET_USER > SUDO_USER
      const envPrecedence = makeAsarPaths(
        {},
        {
          uid: 0,
          env: { AGY_TARGET_USER: 'bob', SUDO_USER: 'alice' },
          homedir: '/root',
          lookupPasswd,
        }
      );
      assert.equal(envPrecedence.account.user, 'bob');
      assert.equal(envPrecedence.account.home, bobHome);

      const cliPrecedence = makeAsarPaths(
        { user: 'alice' },
        {
          uid: 0,
          env: { AGY_TARGET_USER: 'bob', SUDO_USER: 'bob' },
          homedir: '/root',
          lookupPasswd,
        }
      );
      assert.equal(cliPrecedence.account.user, 'alice');
      assert.equal(cliPrecedence.account.home, aliceHome);

      // 5. Invalid explicit AGY_TARGET_USER=root MUST NOT silently fall back to non-root SUDO_USER
      assert.throws(
        () =>
          makeAsarPaths(
            {},
            {
              uid: 0,
              env: { AGY_TARGET_USER: 'root', SUDO_USER: 'alice' },
              homedir: aliceHome,
              lookupPasswd,
            }
          ),
        (err) => err instanceof PatchError && err.exitCode === 2
      );

      // 6. Non-root uid ignores SUDO_USER, respects injected env.HOME, and lets explicit homedir override env.HOME
      const nonRootPaths = makeAsarPaths(
        {},
        { uid: 1000, env: { SUDO_USER: 'bob', HOME: bobHome }, homedir: aliceHome, lookupPasswd }
      );
      assert.deepEqual(nonRootPaths.account, {
        user: null,
        uid: null,
        gid: null,
        home: aliceHome,
      });
      const envHomePaths = makeAsarPaths(
        {},
        { uid: 1000, env: { SUDO_USER: 'root', HOME: bobHome }, lookupPasswd }
      );
      assert.equal(envHomePaths.account.home, bobHome);

      // 6b. Explicit empty/whitespace --user MUST fail rather than silently falling back; padded username trims cleanly
      for (const emptyUser of ['', '   ']) {
        assert.throws(
          () => resolveUserAccount(emptyUser, { uid: 0, env: { SUDO_USER: 'alice' }, homedir: aliceHome, lookupPasswd }),
          (err) => err instanceof PatchError && err.exitCode === 2
        );
      }
      const trimmedExplicit = resolveUserAccount(' alice ', { uid: 0, env: {}, lookupPasswd });
      assert.equal(trimmedExplicit.user, 'alice');

      // 6c. runPacmanHook aligns with resolveUserAccount: refuses bare root, names env source, ignores SUDO_USER for non-root
      assert.throws(
        () => runPacmanHook({}, { uid: 0, env: {}, lookupPasswd, stdout: { write() {} } }),
        (err) => err instanceof PatchError && err.exitCode === 2 && /running as root/.test(err.message)
      );
      assert.throws(
        () => runPacmanHook({}, { uid: 0, env: { SUDO_USER: 'root' }, lookupPasswd, stdout: { write() {} } }),
        (err) => err instanceof PatchError && err.exitCode === 2 && /SUDO_USER/.test(err.message)
      );
      assert.throws(
        () =>
          runPacmanHook(
            {},
            { uid: 0, env: { AGY_TARGET_USER: 'root', SUDO_USER: 'alice' }, lookupPasswd, stdout: { write() {} } }
          ),
        (err) => err instanceof PatchError && err.exitCode === 2 && /AGY_TARGET_USER/.test(err.message)
      );
      let hookAsSudo = '';
      assert.equal(
        runPacmanHook(
          {},
          { uid: 0, env: { SUDO_USER: 'alice' }, lookupPasswd, stdout: { write: (s) => { hookAsSudo += s; } } }
        ),
        0
      );
      assert.match(hookAsSudo, /sync --user alice --quiet/);
      let hookAsNonRoot = '';
      assert.equal(
        runPacmanHook(
          {},
          {
            uid: 1000,
            env: { SUDO_USER: 'root' },
            currentUser: 'alice',
            lookupPasswd,
            stdout: { write: (s) => { hookAsNonRoot += s; } },
          }
        ),
        0
      );
      assert.match(hookAsNonRoot, /sync --user alice --quiet/);

      // 6d. Simulated uid 0 sudo patch + restore reclaims ownership on dirs & backup files, never follows symlinks,
      //     and does not create orphan backup dirs when a hooked asar lacks a backup.
      const installDir = path.join(tmpDir, 'Antigravity');
      fs.mkdirSync(path.join(installDir, 'resources'), { recursive: true });
      const stockAsar = buildSyntheticAsar({
        [ASAR_TARGET]: STOCK_LS_DEFAULTS,
        [UIPATCH_TARGET]: STOCK_LANGUAGE_SERVER,
      });
      const asarFile = path.join(installDir, 'resources', 'app.asar');
      fs.writeFileSync(asarFile, stockAsar);

      const chownCalls = [];
      const mockChown = (targetPath, targetUid, targetGid) => {
        chownCalls.push({ path: path.resolve(targetPath), uid: targetUid, gid: targetGid });
      };
      const patchLogs = [];
      assert.equal(
        runPatchOrSync(
          { installDir },
          {
            mode: 'patch',
            out: (l) => patchLogs.push(l),
            uid: 0,
            env: { SUDO_USER: 'alice' },
            homedir: aliceHome,
            lookupPasswd,
            chownSync: mockChown,
          }
        ),
        0
      );
      const expectedDataDir = path.join(aliceHome, '.local', 'share', 'antigravity-bridge');
      const expectedBackupDir = path.join(expectedDataDir, 'backup');
      const chownedPaths = new Set(chownCalls.map((c) => c.path));
      assert.ok(chownedPaths.has(expectedDataDir));
      assert.ok(chownedPaths.has(expectedBackupDir));
      assert.ok(chownedPaths.has(path.join(expectedBackupDir, 'app.asar.orig')));
      assert.ok(chownedPaths.has(path.join(expectedBackupDir, 'app.asar.orig.json')));
      assert.ok(chownCalls.every((c) => c.uid === 1000 && c.gid === 1000));
      assert.ok(patchLogs.some((l) => l.includes('assigned backup to alice')));

      // Plant a symlink inside backupDir pointing outside; reclaimBackupOwnership MUST skip it completely!
      const outsideSecret = path.join(tmpDir, 'outside-root-file');
      fs.writeFileSync(outsideSecret, 'root-secret', 'utf8');
      const evilLink = path.join(expectedBackupDir, 'evil-link');
      fs.symlinkSync(outsideSecret, evilLink);
      const symlinkChownCalls = [];
      reclaimBackupOwnership(
        makeAsarPaths({}, { uid: 0, env: { SUDO_USER: 'alice' }, homedir: aliceHome, lookupPasswd }),
        [],
        {
          uid: 0,
          chownSync: (p, u, g) => symlinkChownCalls.push({ path: path.resolve(p), uid: u, gid: g }),
        }
      );
      assert.ok(!symlinkChownCalls.some((c) => c.path === path.resolve(evilLink)));
      assert.ok(!symlinkChownCalls.some((c) => c.path === path.resolve(outsideSecret)));
      fs.unlinkSync(evilLink);

      // Simulated uid 0 restore succeeds and reclaims ownership
      assert.equal(
        runRestore(
          { installDir },
          {
            out: () => {},
            uid: 0,
            env: { SUDO_USER: 'alice' },
            homedir: aliceHome,
            lookupPasswd,
            chownSync: mockChown,
          }
        ),
        0
      );

      // Hooked asar with missing backup MUST fail without creating orphan ~/.local/share/antigravity-bridge/backup
      const { buf: hookedOnly } = patchAsarBuffer(stockAsar);
      fs.writeFileSync(asarFile, hookedOnly);
      const bobBackupDir = path.join(bobHome, '.local', 'share', 'antigravity-bridge', 'backup');
      assert.throws(
        () =>
          runPatchOrSync(
            { installDir },
            {
              mode: 'patch',
              out: () => {},
              uid: 0,
              env: { SUDO_USER: 'bob' },
              homedir: bobHome,
              lookupPasswd,
              chownSync: mockChown,
            }
          ),
        (err) => err instanceof PatchError && err.exitCode === 3
      );
      assert.equal(fs.existsSync(bobBackupDir), false);

      // 7. Real getent passwd integration (no mocked lookupPasswd)
      assert.throws(
        () => makeAsarPaths({}, { uid: 0, env: { SUDO_USER: 'root' }, homedir: aliceHome }),
        (err) => err instanceof PatchError && err.exitCode === 2
      );
      if (process.getuid?.() !== 0) {
        const currentUser = os.userInfo().username;
        const realSudoPaths = makeAsarPaths(
          {},
          { uid: 0, env: { SUDO_USER: currentUser }, homedir: aliceHome }
        );
        assert.equal(realSudoPaths.account.user, currentUser);
        assert.ok(realSudoPaths.account.uid > 0);
        assert.ok(realSudoPaths.backupDir.endsWith(path.join('.local', 'share', 'antigravity-bridge', 'backup')));
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('propagates directory fsync I/O errors during patch without reporting completion', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-bridge-dir-eio-'));
    const origFsync = fs.fsyncSync;
    try {
      const installDir = path.join(tmpDir, 'Antigravity');
      const resourcesDir = path.join(installDir, 'resources');
      const backupDir = path.join(tmpDir, 'backup');
      fs.mkdirSync(resourcesDir, { recursive: true });
      const stock = buildSyntheticAsar({ [ASAR_TARGET]: STOCK_LS_DEFAULTS, [UIPATCH_TARGET]: STOCK_LANGUAGE_SERVER });
      fs.writeFileSync(path.join(resourcesDir, 'app.asar'), stock);

      let injected = false;
      fs.fsyncSync = (fd) => {
        if (!injected && fs.fstatSync(fd).isDirectory() && fs.existsSync(path.join(backupDir, 'app.asar.orig.json'))) {
          injected = true;
          throw Object.assign(new Error('simulated directory EIO'), { code: 'EIO' });
        }
        return origFsync(fd);
      };
      const logs = [];
      assert.throws(
        () => runPatchOrSync({ installDir, backupDir }, { mode: 'patch', out: (l) => logs.push(l) }),
        (err) => err.code === 'EIO'
      );
      assert.equal(injected, true);
      assert.equal(logs.some((l) => l.includes('Done.')), false);
      assert.equal(sha256(fs.readFileSync(path.join(backupDir, 'app.asar.orig'))), sha256(stock));
    } finally {
      fs.fsyncSync = origFsync;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('refuses existing non-dedicated backup directory without modifying unrelated files or permissions', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-bridge-shared-bak-'));
    try {
      const installDir = path.join(tmpDir, 'Antigravity');
      const resourcesDir = path.join(installDir, 'resources');
      const sharedDir = path.join(tmpDir, 'shared-dir');
      const aliceHome = path.join(tmpDir, 'home', 'alice');
      fs.mkdirSync(resourcesDir, { recursive: true });
      fs.mkdirSync(sharedDir, { mode: 0o750 });
      fs.chmodSync(sharedDir, 0o750);
      fs.mkdirSync(aliceHome, { recursive: true });

      const unrelated = path.join(sharedDir, 'other.asar');
      fs.writeFileSync(unrelated, 'keep-me', 'utf8');
      const stock = buildSyntheticAsar({ [ASAR_TARGET]: STOCK_LS_DEFAULTS, [UIPATCH_TARGET]: STOCK_LANGUAGE_SERVER });
      const asarFile = path.join(resourcesDir, 'app.asar');
      fs.writeFileSync(asarFile, stock);

      const chownCalls = [];
      assert.throws(
        () =>
          runPatchOrSync(
            { installDir, backupDir: sharedDir },
            {
              mode: 'patch',
              out: () => {},
              uid: 0,
              env: { SUDO_USER: 'alice' },
              homedir: aliceHome,
              lookupPasswd: () => `alice:x:1000:1000:Alice:${aliceHome}:/bin/bash`,
              chownSync: (p) => chownCalls.push(p),
            }
          ),
        (err) => err instanceof PatchError && err.exitCode === 3 && /non-dedicated/.test(err.message)
      );
      assert.equal(fs.statSync(sharedDir).mode & 0o777, 0o750);
      assert.equal(fs.readFileSync(unrelated, 'utf8'), 'keep-me');
      assert.equal(chownCalls.length, 0);
      assert.equal(sha256(fs.readFileSync(asarFile)), sha256(stock));
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('aborts patch without replacing app.asar when required backup ownership update fails', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-bridge-chown-fail-'));
    try {
      const installDir = path.join(tmpDir, 'Antigravity');
      const resourcesDir = path.join(installDir, 'resources');
      const aliceHome = path.join(tmpDir, 'home', 'alice');
      fs.mkdirSync(resourcesDir, { recursive: true });
      fs.mkdirSync(aliceHome, { recursive: true });

      const stock = buildSyntheticAsar({ [ASAR_TARGET]: STOCK_LS_DEFAULTS, [UIPATCH_TARGET]: STOCK_LANGUAGE_SERVER });
      const asarFile = path.join(resourcesDir, 'app.asar');
      fs.writeFileSync(asarFile, stock);

      const logs = [];
      assert.throws(
        () =>
          runPatchOrSync(
            { installDir },
            {
              mode: 'patch',
              out: (l) => logs.push(l),
              uid: 0,
              env: { SUDO_USER: 'alice' },
              homedir: aliceHome,
              lookupPasswd: () => `alice:x:1000:1000:Alice:${aliceHome}:/bin/bash`,
              chownSync: (p) => {
                if (p.endsWith(`${path.sep}backup`)) {
                  throw Object.assign(new Error('simulated chown EIO'), { code: 'EIO' });
                }
              },
            }
          ),
        (err) => err instanceof PatchError && err.exitCode === 1
      );
      assert.equal(sha256(fs.readFileSync(asarFile)), sha256(stock));
      assert.equal(logs.some((l) => l.includes('assigned backup') || l.includes('Done.')), false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('refuses unverified app.asar.orig in existing backup directory while allowing empty install, verified upgrade, and restore', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-bridge-unverified-orig-'));
    try {
      const installDir = path.join(tmpDir, 'Antigravity');
      const resourcesDir = path.join(installDir, 'resources');
      const manualDir = path.join(tmpDir, 'manual-backup');
      const aliceHome = path.join(tmpDir, 'home', 'alice');
      fs.mkdirSync(resourcesDir, { recursive: true });
      fs.mkdirSync(manualDir, { mode: 0o750 });
      fs.chmodSync(manualDir, 0o750);
      fs.mkdirSync(aliceHome, { recursive: true });

      const oldBuild = buildSyntheticAsar({
        [ASAR_TARGET]: STOCK_LS_DEFAULTS,
        [UIPATCH_TARGET]: STOCK_LANGUAGE_SERVER,
        'package.json': '{"version":"old"}',
      });
      const currentBuild = buildSyntheticAsar({
        [ASAR_TARGET]: STOCK_LS_DEFAULTS,
        [UIPATCH_TARGET]: STOCK_LANGUAGE_SERVER,
        'package.json': '{"version":"current"}',
      });
      const upgradedBuild = buildSyntheticAsar({
        [ASAR_TARGET]: STOCK_LS_DEFAULTS,
        [UIPATCH_TARGET]: STOCK_LANGUAGE_SERVER,
        'package.json': '{"version":"upgraded"}',
      });

      const manualOrig = path.join(manualDir, 'app.asar.orig');
      fs.writeFileSync(manualOrig, oldBuild, { mode: 0o640 });
      fs.chmodSync(manualOrig, 0o640);
      const asarFile = path.join(resourcesDir, 'app.asar');
      fs.writeFileSync(asarFile, currentBuild);

      const chownCalls = [];
      const sudoOpts = {
        out: () => {},
        uid: 0,
        env: { SUDO_USER: 'alice' },
        homedir: aliceHome,
        lookupPasswd: () => `alice:x:1000:1000:Alice:${aliceHome}:/bin/bash`,
        chownSync: (p) => chownCalls.push(p),
      };
      for (const dryRun of [true, false]) {
        assert.throws(
          () => runPatchOrSync({ installDir, backupDir: manualDir, dryRun }, { mode: 'patch', ...sudoOpts }),
          (err) => err instanceof PatchError && err.exitCode === 3 && /--backup-dir/.test(err.message)
        );
      }
      assert.equal(sha256(fs.readFileSync(manualOrig)), sha256(oldBuild));
      assert.equal(fs.statSync(manualDir).mode & 0o777, 0o750);
      assert.equal(fs.statSync(manualOrig).mode & 0o777, 0o640);
      assert.equal(chownCalls.length, 0);
      assert.equal(sha256(fs.readFileSync(asarFile)), sha256(currentBuild));

      // Normal controls: empty dir first install -> verified upgrade sync -> restore exact digest.
      const emptyDir = path.join(tmpDir, 'empty-dedicated');
      fs.mkdirSync(emptyDir, { mode: 0o750 });
      assert.equal(runPatchOrSync({ installDir, backupDir: emptyDir }, { mode: 'patch', out: () => {} }), 0);
      fs.writeFileSync(asarFile, upgradedBuild);
      assert.equal(runPatchOrSync({ installDir, backupDir: emptyDir }, { mode: 'sync', out: () => {} }), 0);
      assert.equal(runRestore({ installDir, backupDir: emptyDir }, { out: () => {} }), 0);
      assert.equal(sha256(fs.readFileSync(asarFile)), sha256(upgradedBuild));
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
