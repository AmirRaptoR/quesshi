import { describe, expect, test } from "bun:test";
import { AVATAR_SEEDS, initial, isAvatarSeed, tint } from "./avatar";

describe("avatars", () => {
  test("the palette is today's twelve seeds, each valid", () => {
    expect(AVATAR_SEEDS).toHaveLength(12);
    expect(AVATAR_SEEDS[0]).toBe("avatar-0");
    expect(AVATAR_SEEDS.every(isAvatarSeed)).toBe(true);
  });

  test("a seed outside the palette is not valid", () => {
    expect(isAvatarSeed("avatar-12")).toBe(false);
    expect(isAvatarSeed("")).toBe(false);
  });

  test("a seed always has the same tint, and the twelve swatches are twelve different colours", () => {
    expect(tint("avatar-3")).toBe(tint("avatar-3"));
    expect(tint("avatar-3")).toMatch(/^hsl\(\d+ 55% 62%\)$/);
    expect(new Set(AVATAR_SEEDS.map(tint)).size).toBe(12);
  });

  test("the initial is the name's first letter, upper-cased, or a question mark", () => {
    expect(initial("ann")).toBe("A");
    expect(initial("علی")).toBe("ع");
    expect(initial("")).toBe("?");
  });
});

describe("tint for a seed outside the palette", () => {
  test("is a steady hue computed from the seed", () => {
    expect(tint("someone")).toBe("hsl(243 55% 62%)");
    expect(tint("zed")).toBe("hsl(4 55% 62%)");
    expect(tint("someone")).toBe(tint("someone"));
  });
});
