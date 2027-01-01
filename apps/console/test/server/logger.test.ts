import "reflect-metadata";
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { expect, it, vi } from "vitest";
import { createLogger } from "../../src/server/lib/logger";
import { createTestDatabase } from "./helpers";

it("does not log query parameters or the stack containing them", async () => {
  const { db, client } = await createTestDatabase();
  const marker = randomUUID();
  const output = vi.spyOn(process.stderr, "write").mockReturnValue(true);
  try {
    await db.execute(sql`select ${marker}::integer`).catch((error: unknown) => {
      createLogger().error("write failed", { error });
    });
    const lines = output.mock.calls.map(([line]) => String(line)).join("");
    expect(lines).toContain("Database query failed");
    expect(lines).not.toContain(marker);
  } finally {
    output.mockRestore();
    await client.close();
  }
});
