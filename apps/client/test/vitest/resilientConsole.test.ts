import { afterEach, describe, expect, it, vi } from "vitest";

import { installResilientConsole } from "../../src/utils/resilientConsole.js";

describe("installResilientConsole", () => {
  afterEach(() => {
    process.stdout.removeAllListeners("error");
    process.stderr.removeAllListeners("error");
  });

  const at = () => new Date("2026-09-24T09:00:00.000Z");

  it("timestamps lines and routes warnings and errors to stderr", () => {
    const writes: [number, string][] = [];
    const target = { log: vi.fn(), warn: vi.fn(), error: vi.fn() };
    installResilientConsole(target, (fd, line) => writes.push([fd, line]), at);
    target.log("scan", { block: 1n }, 42);
    target.warn("slow");
    target.error("boom %s", "not a format string here");
    expect(writes).toEqual([
      [1, "2026-09-24T09:00:00.000Z scan { block: 1n } 42\n"],
      [2, "2026-09-24T09:00:00.000Z slow\n"],
      [2, "2026-09-24T09:00:00.000Z boom %s not a format string here\n"],
    ]);
  });

  it("drops a line on ENOSPC instead of throwing, and resumes once space is back", () => {
    const writes: string[] = [];
    let diskFull = true;
    const target = { log: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const handle = installResilientConsole(
      target,
      (_fd, line) => {
        if (diskFull)
          throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
        writes.push(line);
      },
      at,
    );
    expect(() => target.error("first")).not.toThrow();
    expect(() => target.log("second")).not.toThrow();
    expect(handle.droppedLines()).toBe(2);
    diskFull = false;
    target.log("third");
    expect(writes).toEqual(["2026-09-24T09:00:00.000Z third\n"]);
  });

  it("keeps an asynchronous stream error from becoming an uncaught exception", () => {
    const target = { log: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const handle = installResilientConsole(target, () => undefined, at);
    // An 'error' event with no listener throws; with the listener it is counted.
    expect(() => process.stdout.emit("error", new Error("EPIPE"))).not.toThrow();
    expect(() => process.stderr.emit("error", new Error("ENOSPC"))).not.toThrow();
    expect(handle.droppedLines()).toBe(2);
  });
});
