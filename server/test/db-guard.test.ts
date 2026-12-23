// Which databases the suite may empty. Resolves URLs only: it opens no
// connection, so it is safe to run anywhere.
// Run: pnpm test:db-guard
import assert from "node:assert/strict";
import { testDatabaseUrl } from "../scripts/test-database-url.js";

const at = (name: string, host = "localhost:5432") => `postgres://u:p@${host}/${name}`;

function resolve(env: { install?: string; test?: string; dataDir?: string }) {
  const set = (key: string, value: string | undefined) => {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  };
  set("DATABASE_URL", env.install);
  set("DAEDALUS_TEST_DATABASE_URL", env.test);
  set("DAEDALUS_DATA_DIR", env.dataDir);
  return testDatabaseUrl();
}

const derived = resolve({ install: at("shop"), dataDir: "/tmp/daedalus-test-boards" });
assert.equal(derived.name, "shop_test_boards", "one scratch database per test file");
assert.equal(derived.refusal, null);
assert.equal(resolve({ install: at("shop"), test: at("ci_test") }).refusal, null, "a CI database named for tests is allowed");

/* How the live database was wiped: DATABASE_URL named a scratch database, so
   the guard took that for the install and the real one for a scratch. */
assert.match(resolve({ install: at("daedalus_test_openui"), test: at("daedalus") }).refusal ?? "", /configured database/);
assert.match(resolve({ install: at("shop_test_x"), test: at("production") }).refusal ?? "", /not named as a test database/);
assert.match(resolve({ install: at("shop_test"), test: at("shop_test", "127.0.0.1:5432") }).refusal ?? "", /configured database/, "another spelling of the same host is the same database");
assert.match(resolve({ install: at("shop"), test: at("latest_testing") }).refusal ?? "", /not named/, "`_test` has to end a word");

console.log("db-guard: ok");
