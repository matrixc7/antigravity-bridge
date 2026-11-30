import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import {
  ASAR_TARGET,
  asarEntryText,
  ENV_VAR,
  readAsar,
  repack,
  runPatchOrSync,
  runRestore,
  runSelfTest,
  runVerify,
  sha256,
  UIPATCH_ENV_VAR,
  UIPATCH_TARGET,
} from '../src/asar.mjs';

const REAL_ASAR = process.env.AGY_REAL_ASAR || '/opt/Antigravity/resources/app.asar';
const REAL_UIPATCH =
  process.env.AGY_UIPATCH_SCRIPT ||
  path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'antigravity-uipatch', 'antigravity_uipatch.mjs');

describe('Real app.asar & antigravity-uipatch /tmp sandbox layering verification', () => {
  it(
    'passes standalone round-trip AND full 98-bridge -> 99-uipatch layered coexistence + reverse restore in /tmp sandbox',
    { skip: !fs.existsSync(REAL_ASAR) || !fs.existsSync(REAL_UIPATCH) },
    async () => {
      const uipatch = await import(REAL_UIPATCH);
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-bridge-real-layer-'));
      try {
        const installDir = path.join(tmpDir, 'Antigravity');
        const resourcesDir = path.join(installDir, 'resources');
        const bridgeBackupDir = path.join(tmpDir, 'bridge-backup');
        const uipatchBackupDir = path.join(tmpDir, 'uipatch-backup');
        fs.mkdirSync(resourcesDir, { recursive: true });
        fs.mkdirSync(uipatchBackupDir, { recursive: true });

        // Copy real /opt/Antigravity/resources/app.asar into /tmp sandbox (strictly read-only on /opt)
        const hostAsarBuf = fs.readFileSync(REAL_ASAR);
        const hostAsar = readAsar(hostAsarBuf);

        // If host app.asar currently has antigravity-uipatch applied, strip ONLY uipatch's
        // dist/languageServer.js hook inside our /tmp copy to obtain an unhooked baseline for
        // testing the exact stock -> 98-bridge -> 99-uipatch -> reverse-restore stack.
        let baselineBuf = hostAsarBuf;
        const lsSrc = asarEntryText(hostAsar, UIPATCH_TARGET);
        if (lsSrc.includes(UIPATCH_ENV_VAR)) {
          const hookSnippet = uipatch.buildAsarHookSnippet(UIPATCH_ENV_VAR);
          assert.ok(lsSrc.includes(hookSnippet), 'host uipatch snippet should match antigravity_uipatch.mjs');
          const unhookedLs = lsSrc.replace(hookSnippet, uipatch.ASAR_HOOK_ANCHOR);
          baselineBuf = repack(hostAsar, new Map([[UIPATCH_TARGET, Buffer.from(unhookedLs, 'utf8')]]));
        }
        assert.equal(asarEntryText(readAsar(baselineBuf), ASAR_TARGET).includes(ENV_VAR), false);
        assert.equal(asarEntryText(readAsar(baselineBuf), UIPATCH_TARGET).includes(UIPATCH_ENV_VAR), false);

        const baselineSha = sha256(baselineBuf);
        const sandboxAsar = path.join(resourcesDir, 'app.asar');
        fs.writeFileSync(sandboxAsar, baselineBuf);

        const noopOut = () => {};

        // --- Test A: Standalone bridge self-test -> patch -> verify -> restore ---
        assert.equal(runSelfTest({ installDir, backupDir: bridgeBackupDir }, { out: noopOut }), 0);
        assert.equal(
          runPatchOrSync({ installDir, backupDir: bridgeBackupDir }, { mode: 'patch', out: noopOut }),
          0
        );
        assert.equal(runVerify({ installDir, backupDir: bridgeBackupDir }, { out: noopOut }), 0);
        assert.equal(runRestore({ installDir, backupDir: bridgeBackupDir }, { out: noopOut }), 0);
        assert.equal(sha256(fs.readFileSync(sandboxAsar)), baselineSha);

        // --- Test B: Full 98-bridge -> 99-uipatch layered stack ---
        // Step 1: 98-antigravity-bridge patches dist/lsDefaults.js
        assert.equal(
          runPatchOrSync({ installDir, backupDir: bridgeBackupDir }, { mode: 'sync', out: noopOut }),
          0
        );
        const afterBridgeBuf = fs.readFileSync(sandboxAsar);
        const afterBridgeSha = sha256(afterBridgeBuf);

        // Step 2: 99-antigravity-uipatch records its paired backup & append-only patches dist/languageServer.js
        const uipatchPaths = {
          asar: sandboxAsar,
          unpacked: path.join(resourcesDir, 'app.asar.unpacked'),
          backup: uipatchBackupDir,
        };
        const uipatchBak = uipatch.ensurePairedBackup(uipatchPaths, afterBridgeBuf, false);
        assert.equal(uipatchBak.refreshed, true);
        const { buf: afterBothBuf, changed: uipatchChanged } = uipatch.patchAsarBuffer(afterBridgeBuf);
        assert.equal(uipatchChanged, true);
        fs.writeFileSync(sandboxAsar, afterBothBuf);

        // Step 3: Verify BOTH tools report healthy simultaneously!
        const finalAsar = readAsar(afterBothBuf);
        assert.equal(asarEntryText(finalAsar, ASAR_TARGET).includes(ENV_VAR), true);
        assert.equal(asarEntryText(finalAsar, UIPATCH_TARGET).includes(UIPATCH_ENV_VAR), true);

        // bridge verify passes (exit 0, entry-level healthy + detects uipatch coexistence)
        const verifyLines = [];
        assert.equal(
          runVerify({ installDir, backupDir: bridgeBackupDir }, { out: (l) => verifyLines.push(l) }),
          0
        );
        assert.ok(verifyLines.some((l) => l.includes('coexists with antigravity-uipatch')));
        assert.ok(verifyLines.some((l) => l.includes('entry-level')));

        // uipatch pairsWith passes (backup = bridge-patched, current = both-patched)
        const uipatchBackupBuf = fs.readFileSync(path.join(uipatchBackupDir, 'app.asar.orig'));
        assert.equal(sha256(uipatchBackupBuf), afterBridgeSha);
        assert.equal(uipatch.pairsWith(uipatchBackupBuf, afterBothBuf), true);

        // Step 4: Out-of-order restore (bridge restore before uipatch restore) is safely rejected
        assert.throws(
          () => runRestore({ installDir, backupDir: bridgeBackupDir }, { out: noopOut }),
          /Restore antigravity-uipatch first/
        );

        // Step 5: Reverse-order uninstall (uipatch restore -> bridge restore) recovers EXACT baseline SHA-256!
        fs.writeFileSync(sandboxAsar, uipatchBackupBuf);
        assert.equal(sha256(fs.readFileSync(sandboxAsar)), afterBridgeSha);
        assert.equal(runRestore({ installDir, backupDir: bridgeBackupDir }, { out: noopOut }), 0);
        assert.equal(sha256(fs.readFileSync(sandboxAsar)), baselineSha);
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    }
  );
});
