import { test } from "node:test";
import { MemoryStore } from "../../src/signals/memoryStore.js";
import { STORE_CONTRACT } from "./storeContract.js";

for (const [name, run] of STORE_CONTRACT) {
  test(`MemoryStore: ${name}`, async () => {
    const store = new MemoryStore();
    await run({
      store,
      seed: async (status) => store.addSignal({ id: "1", slug: "w", name: "w", status, settings: {}, activeVersionId: "v1" }, { id: "v1", signalId: "1", version: 1, definition: { nodes: [], edges: [], triggers: [] } }),
    });
  });
}
