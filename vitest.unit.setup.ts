import { vi } from "vitest";

// Unit tests must not import the developer's wallet or provider credentials.
vi.mock("dotenv", () => ({
  default: { config: () => ({ parsed: {} }) },
  config: () => ({ parsed: {} }),
}));
