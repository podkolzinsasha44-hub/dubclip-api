import { test } from "node:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";
test("Legacy import survives a new process and rejects overwrite", async () => {
  const folder = await mkdtemp(join(tmpdir(), "cf-test-"));
  const run = (script) =>
    execFileSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        "import * as db from './store.mjs';" +
          script +
          ";await db.closeTestStore()",
      ],
      {
        encoding: "utf8",
        env: { ...process.env, NODE_ENV: "test", CF_TEST_DIR: folder },
      },
    );
  run(
    "await db.importSnapshot({'9001':{credits:13,paymentIds:['legacy_charge']}})",
  );
  assert.equal(
    run(
      "console.log((await db.loadUsers(9001))['9001'].credits,(await db.sql('SELECT charge FROM cf_payments')).rows[0].charge);await db.importSnapshot({}).then(()=>{throw Error('duplicate import')},()=>{})",
    ).trim(),
    "13 legacy_charge",
  );
});
