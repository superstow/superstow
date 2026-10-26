import { describe, expect, it } from "vitest";
import { accessMarkFor } from "@/lib/folders/access-levels";

const name = (k: string) => k.split("/").pop() ?? k;

describe("accessMarkFor", () => {
  it("draws nothing for the private default", () => {
    expect(
      accessMarkFor({ level: "private", own: false, from: null }, () => "private", name),
    ).toBeNull();
  });

  it("draws nothing for a private rule that changes nothing", () => {
    expect(
      accessMarkFor({ level: "private", own: true, from: null }, () => "private", name),
    ).toBeNull();
  });

  it("marks a private exception under a readable parent", () => {
    expect(
      accessMarkFor({ level: "private", own: true, from: null }, () => "shared", name),
    ).toEqual({
      level: "private",
      inherited: false,
      where: "set here",
      label: "Private, set here",
    });
  });

  it("marks a level set here brightly", () => {
    expect(
      accessMarkFor({ level: "trusted", own: true, from: null }, () => "private", name),
    ).toEqual({
      level: "trusted",
      inherited: false,
      where: "set here",
      label: "Trusted, set here",
    });
  });

  it("marks an inherited level dimly, naming where it comes from", () => {
    expect(
      accessMarkFor({ level: "shared", own: false, from: "work/projects" }, () => "shared", name),
    ).toEqual({
      level: "shared",
      inherited: true,
      where: "from projects",
      label: "Shared, inherited, from projects",
    });
  });
});
