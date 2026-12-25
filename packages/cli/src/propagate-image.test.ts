import { describe, expect, it } from "vitest";
import { pickAppImage } from "./propagate.js";

describe("pickAppImage", () => {
  it("pins the app service's running image, not a sidecar's", () => {
    expect(pickAppImage("redis redis:8-alpine\napp ghcr.io/x/site-web:abc\n")).toBe("ghcr.io/x/site-web:abc");
  });
  it("uses the only service, and gives up when it cannot tell", () => {
    expect(pickAppImage("site ghcr.io/x/y:1")).toBe("ghcr.io/x/y:1");
    expect(pickAppImage("a x:1\nb y:1")).toBeUndefined();
    expect(pickAppImage("")).toBeUndefined();
  });
});
