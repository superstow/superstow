import { afterEach, describe, expect, it, vi } from "vitest";
import { api } from "@/lib/api/client";
import { clientIdStore } from "@/lib/client-id";

describe("api client — x-client-id header", () => {
  afterEach(() => vi.restoreAllMocks());

  it("stamps the originating client id on every request", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({}), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );

    await api.siteConfig.get();

    expect(fetchSpy).toHaveBeenCalled();
    const init = fetchSpy.mock.calls[0]?.[1] as RequestInit;
    const headers = init.headers as Record<string, string>;
    expect(headers["x-client-id"]).toBe(clientIdStore.get());
  });
});
