import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { NODE_ENGINES, nodeMeetsFloor } from "../src/lib/node-floor.js";

describe("the Node floor", () => {
  it("admits the first release of each line built on OpenSSL 3.5, and nothing older", () => {
    // 22.20.0 and 24.5.0 were the first to negotiate X25519MLKEM768.
    for (const version of ["22.20.0", "22.23.5", "24.5.0", "24.22.2", "25.0.0", "26.1.0"]) {
      expect(nodeMeetsFloor(version), version).toBe(true);
    }
    // 23 never moved to OpenSSL 3.5 and is past its end of life.
    for (const version of ["18.17.0", "20.20.2", "22.19.0", "23.11.0", "24.4.1", "nonsense"]) {
      expect(nodeMeetsFloor(version), version).toBe(false);
    }
  });

  it("is what package.json declares", () => {
    const pkg = JSON.parse(readFileSync(join(__dirname, "..", "package.json"), "utf8"));
    expect(pkg.engines.node).toBe(NODE_ENGINES);
  });
});
