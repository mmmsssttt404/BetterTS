import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readJsonSafe, writeJsonAtomic } from "../dist/state-store.js";

test("writeJsonAtomic and readJsonSafe handle nested directories and corrupt files", () => {
    const base = mkdtempSync(join(tmpdir(), "betterts-store-"));
    try {
        const target = join(base, "nested", "state.json");
        assert.deepEqual(readJsonSafe(target, { ok: false }), { ok: false });

        writeJsonAtomic(target, { queue: [1, 2, 3], mode: "r128" }, { pretty: true });
        assert.deepEqual(readJsonSafe(target, null), { queue: [1, 2, 3], mode: "r128" });

        writeFileSync(target, "{broken json", "utf8");
        assert.deepEqual(readJsonSafe(target, { fallback: true }), { fallback: true });
    } finally {
        rmSync(base, { recursive: true, force: true });
    }
});
