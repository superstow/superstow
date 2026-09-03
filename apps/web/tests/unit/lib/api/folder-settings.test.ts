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

    // Shared first: trusting a folder no agent can see is refused, because
    // auto-accept applies to proposals and none can arrive.
    await api.folders.settings.setAgentReadable("captures/inbox", true);
    const created = await api.folders.settings.upsert("captures/inbox", true);
    expect(created).toEqual({
      folder_path: "captures/inbox",
      auto_accept: true,
      agent_readable: true,
    });

    const listed = await api.folders.settings.list();
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({ folder_path: "captures/inbox", auto_accept: true });

    await api.folders.settings.delete("captures/inbox");
    expect(await api.folders.settings.list()).toEqual([]);
  });

  it("upsert flips an existing folder's flag without duplicating it", async () => {
    await api.folders.settings.setAgentReadable("work", true);
    await api.folders.settings.upsert("work", true);
    await api.folders.settings.upsert("work", false);
    const listed = await api.folders.settings.list();
    expect(listed).toHaveLength(1);
    expect(listed[0]?.auto_accept).toBe(false);
  });

  it("refuses to trust a folder that agents cannot read", async () => {
    await expect(api.folders.settings.upsert("private", true)).rejects.toBeInstanceOf(
      ApiErrorResponse,
    );
  });

  it("keeps the two flags independent on one row", async () => {
    await api.folders.settings.setAgentReadable("work", true);
    await api.folders.settings.upsert("work", true);

    // Clearing the sharing opinion must not silently untrust the folder, and
    // writing trust must not restate the sharing decision.
    const cleared = await api.folders.settings.setAgentReadable("work", null);
    expect(cleared.agent_readable).toBeNull();
    expect(cleared.auto_accept).toBe(true);
  });

  it("clears an opinion rather than withholding, so the folder inherits again", async () => {
    await api.folders.settings.setAgentReadable("work", true);
    const withheld = await api.folders.settings.setAgentReadable("work/salaries", false);
    expect(withheld.agent_readable).toBe(false);

    const cleared = await api.folders.settings.setAgentReadable("work/salaries", null);
    expect(cleared.agent_readable).toBeNull();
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
    await api.folders.settings.setAgentReadable("a/b/c", true);
    await api.folders.settings.upsert("a/b/c", true);
    await api.folders.settings.delete("a/b/c");
    expect(await api.folders.settings.list()).toEqual([]);
  });
});
