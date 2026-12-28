/* Empties one side's scratch database and says where it is. The server suite's own guard picks the name and refuses an
   install's: never go around it. Run by `servers.mjs` through the server's tsx, for the `server/` in the folder it is
   given, with DAEDALUS_DATA_DIR naming the side. */
import { join } from "node:path";

const scripts = join(process.argv[2]!, "scripts");
const { testDatabaseUrl } = await import(join(scripts, "test-database-url.ts"));
await import(join(scripts, "create-test-db.mjs"));
console.log(testDatabaseUrl().scratch.toString());
