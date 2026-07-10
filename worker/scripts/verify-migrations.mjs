import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

const wrangler = process.platform === "win32"
  ? "node_modules/.bin/wrangler.cmd"
  : "node_modules/.bin/wrangler";

function run(args) {
  const result = spawnSync(
    wrangler,
    args,
    { cwd: process.cwd(), encoding: "utf8", stdio: "pipe" }
  );
  process.stdout.write(result.stdout ?? "");
  process.stderr.write(result.stderr ?? "");
  if (result.status !== 0) process.exit(result.status ?? 1);
}

function withState(prefix, operation) {
  const state = mkdtempSync(join(tmpdir(), prefix));
  try { operation(state); }
  finally { rmSync(state, { recursive: true, force: true }); }
}

// Scenario 1: brand-new deployment.
withState("bite-d1-fresh-", (state) => {
  run(["d1", "migrations", "apply", "bite_db", "--local", "--persist-to", state]);
});

// Scenario 2: an installation whose base schema was provisioned before the
// migration directories were consolidated. Adoption is explicit: first prove
// the old 0001-0003 schema applies, then seed only those verified ledger rows,
// and finally run the normal 0004+ upgrade chain.
withState("bite-d1-adopted-", (state) => {
  for (const name of ["0001_initial.sql", "0002_food_and_lab_columns.sql", "0003_v2_tables.sql"]) {
    run([
      "d1", "execute", "bite_db", "--local", "--persist-to", state,
      "--file", resolve("migrations", name),
    ]);
  }
  run([
    "d1", "execute", "bite_db", "--local", "--persist-to", state,
    "--command",
    "CREATE TABLE d1_migrations(id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL);" +
      "INSERT INTO d1_migrations(name) VALUES ('0001_initial.sql'),('0002_food_and_lab_columns.sql'),('0003_v2_tables.sql');",
  ]);
  run(["d1", "migrations", "apply", "bite_db", "--local", "--persist-to", state]);
});
