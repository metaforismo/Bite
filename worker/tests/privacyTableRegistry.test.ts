import { getTableColumns, getTableName } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { tables } from "../src/db/schema";
import {
  LEGACY_USER_SCOPED_TABLE_COUNT,
  PRIVACY_TABLE_REGISTRY,
} from "../src/privacy/table-registry";

describe("privacy table registry", () => {
  it("classifies every user-scoped schema table exactly once", () => {
    const discovered = Object.values(tables)
      .filter((table) => "firebaseUid" in getTableColumns(table))
      .map((table) => getTableName(table))
      .sort();
    const registered = PRIVACY_TABLE_REGISTRY.map((entry) => entry.table).sort();
    expect(new Set(registered).size).toBe(registered.length);
    expect(registered).toEqual(discovered);
    expect(discovered.length - 3).toBe(LEGACY_USER_SCOPED_TABLE_COUNT);
  });

  it("never permits declared credentials or capability tokens in exports", () => {
    for (const definition of PRIVACY_TABLE_REGISTRY) {
      for (const secret of definition.secretColumns) {
        expect(
          definition.exportPolicy === "exclude_operational"
            || (definition.redactColumns as readonly string[]).includes(secret),
          `${definition.table}.${secret} must be excluded or redacted`,
        ).toBe(true);
      }
    }
  });

  it("uses a deterministic, dependency-safe deletion order", () => {
    const orders = PRIVACY_TABLE_REGISTRY.map((entry) => entry.deletionOrder);
    expect(new Set(orders).size).toBe(orders.length);
    expect(PRIVACY_TABLE_REGISTRY.find((entry) => entry.table === "users")?.deletionOrder)
      .toBe(Math.max(...orders));
  });
});
