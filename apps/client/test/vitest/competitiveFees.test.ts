import { parseGwei } from "viem";
import { describe, expect, it } from "vitest";

import { selectCompetitiveFees } from "../../src/utils/competitiveFees.js";

describe("competitive Flashblocks fee selection", () => {
  it("applies a floor while preserving base-fee headroom", () => {
    const selected = selectCompetitiveFees(
      parseGwei("0.001"),
      parseGwei("0.021"),
      1.25,
      parseGwei("0.01"),
      parseGwei("0.1"),
    );

    expect(selected.maxPriorityFeePerGas).toBe(parseGwei("0.01"));
    expect(selected.maxFeePerGas).toBe(parseGwei("0.03"));
  });

  it("caps a priority fee spike", () => {
    const selected = selectCompetitiveFees(
      parseGwei("0.2"),
      parseGwei("0.25"),
      2,
      parseGwei("0.01"),
      parseGwei("0.1"),
    );

    expect(selected.maxPriorityFeePerGas).toBe(parseGwei("0.1"));
    expect(selected.maxFeePerGas).toBe(parseGwei("0.15"));
  });
});
