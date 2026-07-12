import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { api } from "@/lib/api/client";
import { ApiErrorResponse } from "@/lib/api/errors";
import { install } from "@/lib/api/mock/install";
import { sessionStore } from "@/lib/session";

const originalFetch = globalThis.fetch;

beforeEach(async () => {
  (globalThis as { window?: object }).window ??= {};
  (window as unknown as Record<string, unknown>).__mvMockLatency = false;
  await install();
  sessionStore.signOut();
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  sessionStore.signOut();
});

describe("folder settings API", () => {
  it("starts empty, upserts, lists, and deletes a trusted folder", async () => {
    expect(await api.folders.settings.list()).toEqual([]);

    const created = await api.folders.settings.upsert("captures/inbox", true);
    expect(created).toEqual({ folder_path: "captures/inbox", auto_accept: true });

    const listed = await api.folders.settings.list();
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({ folder_path: "captures/inbox", auto_accept: true });

    await api.folders.settings.delete("captures/inbox");
    expect(await api.folders.settings.list()).toEqual([]);
  });

  it("upsert flips an existing folder's flag without duplicating it", async () => {
    await api.folders.settings.upsert("work", true);
    await api.folders.settings.upsert("work", false);
    const listed = await api.folders.settings.list();
    expect(listed).toHaveLength(1);
    expect(listed[0]?.auto_accept).toBe(false);
  });

  it("rejects an invalid folder path", async () => {
    await expect(api.folders.settings.upsert("/leading-slash", true)).rejects.toBeInstanceOf(
      ApiErrorResponse,
    );
  });

  it("404s when deleting a folder that isn't configured", async () => {
    await expect(api.folders.settings.delete("never-set")).rejects.toMatchObject({
      code: "not_found",
    });
  });

  it("deletes a folder whose path contains slashes (wildcard route)", async () => {
    await api.folders.settings.upsert("a/b/c", true);
    await api.folders.settings.delete("a/b/c");
    expect(await api.folders.settings.list()).toEqual([]);
  });
});
