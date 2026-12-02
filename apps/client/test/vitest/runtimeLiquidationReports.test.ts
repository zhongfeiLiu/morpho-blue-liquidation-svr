import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  DEFAULT_LIQUIDATION_REPORTS_POLL_INTERVAL_MS,
  DEFAULT_LIQUIDATION_REPORTS_TIMEOUT_MS,
  LiquidationReportsConfigError,
  MAX_TELEGRAM_ENV_FILE_BYTES,
  runtimeLiquidationReportsConfig,
  type LiquidationReportsEnv,
} from "../../../config/src/runtimeLiquidationReports";

// vitest.unit.setup.ts mocks dotenv with config() only. These tests need the real,
// data-only parse(); config() stays a stub so no .env file is ever loaded.
vi.mock("dotenv", async (importOriginal) => {
  const actual = await importOriginal<{ parse: (source: string) => Record<string, string> }>();
  const config = () => ({ parsed: {} });
  return { default: { config, parse: actual.parse }, config, parse: actual.parse };
});

const ENV_FILE = "LIQUIDATION_REPORTS_TELEGRAM_ENV_FILE";
const DIRECT = { TELEGRAM_BOT_TOKEN: "1:test", TELEGRAM_CHAT_ID: "@dummy_chat" };
const FILE_CREDENTIALS = "TELEGRAM_BOT_TOKEN=2:test\nTELEGRAM_CHAT_ID=-1001234567890\n";
const SYMLINK_ERROR = `${ENV_FILE} must not be or pass through a symbolic link`;
const TIMER_ERROR = " must be a decimal integer from 1 to 2147483647";

let root = "";

beforeEach(() => {
  // realpath: on macOS os.tmpdir() lives behind the /var -> /private/var symlink.
  root = realpathSync(mkdtempSync(join(tmpdir(), "liquidation-reports-config-")));
  vi.stubEnv("HOME", join(root, "empty-home"));
});

afterEach(() => {
  vi.unstubAllEnvs();
  if (root !== "") rmSync(root, { recursive: true, force: true });
  root = "";
});

function reportsEnv(overrides: Record<string, string> = {}): Record<string, string> {
  return {
    LIQUIDATION_REPORTS_ENABLED: "true",
    LIQUIDATION_REPORTS_DIR: join(root, "reports"),
    ...overrides,
  };
}

function writeFixture(name: string, content: string): string {
  const filePath = join(root, name);
  writeFileSync(filePath, content);
  return filePath;
}

/** Records every variable name the parser reads. */
function recordingEnv(values: Record<string, string>) {
  const accessed: string[] = [];
  const env: LiquidationReportsEnv = new Proxy(values, {
    get(target, key, receiver) {
      if (typeof key === "string") accessed.push(key);
      return Reflect.get(target, key, receiver) as unknown;
    },
  });
  return { env, accessed };
}

function configError(env: LiquidationReportsEnv): Error {
  try {
    runtimeLiquidationReportsConfig(env);
  } catch (error) {
    expect(error).toBeInstanceOf(LiquidationReportsConfigError);
    return error as Error;
  }
  throw new Error("expected a liquidation reports configuration error");
}

describe("runtimeLiquidationReportsConfig", () => {
  it("is off when absent or false and then reads no other variable or file", () => {
    const oversized = writeFixture("oversized.env", "#".repeat(MAX_TELEGRAM_ENV_FILE_BYTES + 1));
    const link = join(root, "link.env");
    symlinkSync(oversized, link);
    const invalid = {
      LIQUIDATION_REPORTS_DIR: "relative/reports",
      LIQUIDATION_REPORTS_POLL_INTERVAL_MS: "-1",
      LIQUIDATION_REPORTS_TIMEOUT_MS: "1e3",
      TELEGRAM_BOT_TOKEN: "not a token",
      TELEGRAM_CHAT_ID: "not a chat",
      [ENV_FILE]: link,
    };

    for (const enabled of [undefined, "false"]) {
      const { env, accessed } = recordingEnv(
        enabled === undefined ? invalid : { ...invalid, LIQUIDATION_REPORTS_ENABLED: enabled },
      );
      expect(runtimeLiquidationReportsConfig(env)).toBeUndefined();
      expect(accessed).toStrictEqual(["LIQUIDATION_REPORTS_ENABLED"]);
    }
  });

  it("reads process.env by default", () => {
    vi.stubEnv("LIQUIDATION_REPORTS_ENABLED", "false");
    vi.stubEnv("LIQUIDATION_REPORTS_DIR", "relative");
    vi.stubEnv("TELEGRAM_BOT_TOKEN", "not a token");
    vi.stubEnv(ENV_FILE, "relative.env");
    expect(runtimeLiquidationReportsConfig()).toBeUndefined();

    vi.stubEnv("LIQUIDATION_REPORTS_ENABLED", "true");
    vi.stubEnv("LIQUIDATION_REPORTS_DIR", join(root, "reports"));
    vi.stubEnv("TELEGRAM_BOT_TOKEN", "1:test");
    vi.stubEnv("TELEGRAM_CHAT_ID", "@dummy_chat");
    vi.stubEnv("LIQUIDATION_REPORTS_POLL_INTERVAL_MS", "250");
    vi.stubEnv("LIQUIDATION_REPORTS_TIMEOUT_MS", "2147483647");
    expect(runtimeLiquidationReportsConfig()).toStrictEqual({
      directory: join(root, "reports"),
      botToken: "1:test",
      chatId: "@dummy_chat",
      pollIntervalMs: 250,
      timeoutMs: 2_147_483_647,
    });
  });

  it("accepts only exactly true or false for LIQUIDATION_REPORTS_ENABLED", () => {
    for (const enabled of ["TRUE", "True", "1", "yes", "", " true", "true\n"]) {
      expect(configError(reportsEnv({ ...DIRECT, LIQUIDATION_REPORTS_ENABLED: enabled })).message).toBe(
        'LIQUIDATION_REPORTS_ENABLED must be exactly "true" or "false"',
      );
    }
  });

  it("requires an explicit normalized absolute reports directory", () => {
    expect(configError({ LIQUIDATION_REPORTS_ENABLED: "true", ...DIRECT }).message).toBe(
      "LIQUIDATION_REPORTS_DIR is required when LIQUIDATION_REPORTS_ENABLED=true",
    );
    const invalid = [
      "",
      "reports",
      "./reports",
      "~/reports",
      root + "/../escape",
      root + "/./reports",
      " " + root,
      root + "/reports\n",
    ];
    for (const directory of invalid) {
      expect(configError(reportsEnv({ ...DIRECT, LIQUIDATION_REPORTS_DIR: directory })).message).toMatch(
        /^LIQUIDATION_REPORTS_DIR must be an absolute path/,
      );
    }
    const spaced = runtimeLiquidationReportsConfig(
      reportsEnv({ ...DIRECT, LIQUIDATION_REPORTS_DIR: root + "/with space/reports/" }),
    );
    expect(spaced?.directory).toBe(root + "/with space/reports");
  });

  it("defaults timers and rejects malformed or out-of-range values", () => {
    expect(DEFAULT_LIQUIDATION_REPORTS_POLL_INTERVAL_MS).toBe(5000);
    expect(DEFAULT_LIQUIDATION_REPORTS_TIMEOUT_MS).toBe(10000);
    expect(runtimeLiquidationReportsConfig(reportsEnv(DIRECT))).toStrictEqual({
      directory: join(root, "reports"),
      botToken: "1:test",
      chatId: "@dummy_chat",
      pollIntervalMs: 5000,
      timeoutMs: 10000,
    });
    const invalid = [
      "",
      "0",
      "-1",
      "+5",
      "1.5",
      "1e3",
      "0x10",
      "05000",
      " 5000",
      "5000 ",
      "Infinity",
      "NaN",
      "2147483648",
      "9007199254740993",
    ];
    for (const name of ["LIQUIDATION_REPORTS_POLL_INTERVAL_MS", "LIQUIDATION_REPORTS_TIMEOUT_MS"]) {
      expect(runtimeLiquidationReportsConfig(reportsEnv({ ...DIRECT, [name]: "1" }))).toBeDefined();
      for (const value of invalid) {
        expect(configError(reportsEnv({ ...DIRECT, [name]: value })).message).toBe(name + TIMER_ERROR);
      }
    }
  });

  it("validates Telegram credential formats without trimming", () => {
    for (const botToken of ["1:test", "123456:ABC-def_XYZ"]) {
      const parsed = runtimeLiquidationReportsConfig(reportsEnv({ ...DIRECT, TELEGRAM_BOT_TOKEN: botToken }));
      expect(parsed?.botToken).toBe(botToken);
    }
    for (const chatId of ["123456789", "-1001234567890", "@dummy_chat", "@abcd"]) {
      const parsed = runtimeLiquidationReportsConfig(reportsEnv({ ...DIRECT, TELEGRAM_CHAT_ID: chatId }));
      expect(parsed?.chatId).toBe(chatId);
    }
    const invalidTokens = [
      "",
      "test",
      "abc:def",
      "1:",
      ":abc",
      "1:te st",
      "1:test\n",
      " 1:test",
      "1:a/b",
      "1:a?b",
      "1:a#b",
      "1:tést",
    ];
    for (const botToken of invalidTokens) {
      expect(configError(reportsEnv({ ...DIRECT, TELEGRAM_BOT_TOKEN: botToken })).message).toMatch(
        /^TELEGRAM_BOT_TOKEN is invalid/,
      );
    }
    const invalidChats = [
      "",
      "0",
      "-0",
      "+1",
      "1.5",
      "12 34",
      "123\n",
      "@",
      "@abc",
      "@1abc",
      "@user-name",
      "@user name",
    ];
    for (const chatId of invalidChats) {
      expect(configError(reportsEnv({ ...DIRECT, TELEGRAM_CHAT_ID: chatId })).message).toMatch(
        /^TELEGRAM_CHAT_ID is invalid/,
      );
    }
  });

  it("requires both credentials directly or from the fallback file", () => {
    expect(configError(reportsEnv({ TELEGRAM_CHAT_ID: "@dummy_chat" })).message).toMatch(
      /^TELEGRAM_BOT_TOKEN is required when LIQUIDATION_REPORTS_ENABLED=true/,
    );
    expect(configError(reportsEnv({ TELEGRAM_BOT_TOKEN: "1:test" })).message).toMatch(
      /^TELEGRAM_CHAT_ID is required when LIQUIDATION_REPORTS_ENABLED=true/,
    );
    const chatOnly = writeFixture("chat-only.env", "TELEGRAM_CHAT_ID=@dummy_chat\nOTHER=1\n");
    expect(configError(reportsEnv({ [ENV_FILE]: chatOnly })).message).toMatch(/^TELEGRAM_BOT_TOKEN is required/);
  });

  it("prefers direct credentials and skips the fallback file when both are set", () => {
    const { env, accessed } = recordingEnv(reportsEnv({ ...DIRECT, [ENV_FILE]: join(root, "missing.env") }));
    expect(runtimeLiquidationReportsConfig(env)).toMatchObject({ botToken: "1:test", chatId: "@dummy_chat" });
    expect(accessed).not.toContain(ENV_FILE);
  });

  it("fills only missing credentials from the fallback file", () => {
    const envFile = writeFixture("telegram.env", FILE_CREDENTIALS);
    expect(
      runtimeLiquidationReportsConfig(reportsEnv({ TELEGRAM_BOT_TOKEN: "1:test", [ENV_FILE]: envFile })),
    ).toMatchObject({ botToken: "1:test", chatId: "-1001234567890" });
    expect(
      runtimeLiquidationReportsConfig(reportsEnv({ TELEGRAM_CHAT_ID: "@dummy_chat", [ENV_FILE]: envFile })),
    ).toMatchObject({ botToken: "2:test", chatId: "@dummy_chat" });
  });

  it("never silently replaces a direct credential that is set but invalid", () => {
    const envFile = writeFixture("telegram.env", FILE_CREDENTIALS);
    expect(
      configError(reportsEnv({ TELEGRAM_BOT_TOKEN: "invalid token", [ENV_FILE]: envFile })).message,
    ).toMatch(/^TELEGRAM_BOT_TOKEN is invalid/);
    expect(
      configError(reportsEnv({ TELEGRAM_BOT_TOKEN: "1:test", TELEGRAM_CHAT_ID: "", [ENV_FILE]: envFile })).message,
    ).toMatch(/^TELEGRAM_CHAT_ID is invalid/);
  });

  it("parses the fallback file as data and keeps only the Telegram keys", () => {
    const marker = join(root, "executed-marker");
    const envFile = writeFixture(
      "telegram.env",
      [
        "# dummy Telegram credentials",
        "# TELEGRAM_BOT_TOKEN=999:commented_out",
        "LIVE_TRADING=true",
        'NODE_OPTIONS="--require ./never-loaded.cjs"',
        "LIQUIDATION_PRIVATE_KEY_8453=0x" + "11".repeat(32),
        "DIRECT_GAS_LIMIT=5000000",
        "LIQUIDATION_REPORTS_ENABLED=false",
        "LIQUIDATION_REPORTS_DIR=/elsewhere",
        "EXECUTED_SUBSHELL=$(touch '" + marker + "')",
        "`touch '" + marker + "'`",
        "touch '" + marker + "'; echo injected",
        'export TELEGRAM_BOT_TOKEN="2:test"  # inline comment',
        "TELEGRAM_CHAT_ID='-1001234567890'",
        "",
      ].join("\r\n"),
    );
    const processEnvBefore = { ...process.env };

    const config = runtimeLiquidationReportsConfig(reportsEnv({ [ENV_FILE]: envFile }));

    expect(config).toStrictEqual({
      directory: join(root, "reports"),
      botToken: "2:test",
      chatId: "-1001234567890",
      pollIntervalMs: 5000,
      timeoutMs: 10000,
    });
    expect({ ...process.env }).toStrictEqual(processEnvBefore);
    expect(existsSync(marker)).toBe(false);
  });

  it("refuses unsafe fallback file paths and non-regular files", () => {
    const realDir = join(root, "real-dir");
    mkdirSync(realDir);
    const realFile = join(realDir, "telegram.env");
    writeFileSync(realFile, FILE_CREDENTIALS);
    const fileLink = join(root, "link.env");
    symlinkSync(realFile, fileLink);
    const dirLink = join(root, "dir-link");
    symlinkSync(realDir, dirLink);
    const refusal = (envFile: string) => configError(reportsEnv({ [ENV_FILE]: envFile })).message;

    expect(runtimeLiquidationReportsConfig(reportsEnv({ [ENV_FILE]: realFile }))?.botToken).toBe("2:test");
    expect(refusal(fileLink)).toBe(SYMLINK_ERROR);
    expect(refusal(join(dirLink, "telegram.env"))).toBe(SYMLINK_ERROR);
    expect(refusal(realDir)).toBe(ENV_FILE + " must be a regular file");
    expect(refusal(join(root, "absent.env"))).toBe(ENV_FILE + " could not be read");
    for (const unsafe of ["", "telegram.env", "./telegram.env", root + "/../telegram.env"]) {
      expect(refusal(unsafe)).toMatch(/^LIQUIDATION_REPORTS_TELEGRAM_ENV_FILE must be an absolute path/);
    }
  });

  it("accepts a fallback file of exactly 64 KiB and refuses a larger one", () => {
    const prefix = FILE_CREDENTIALS + "#";
    const padding = MAX_TELEGRAM_ENV_FILE_BYTES - prefix.length;
    const exact = writeFixture("exact.env", prefix + "x".repeat(padding));
    const oversized = writeFixture("oversized.env", prefix + "x".repeat(padding + 1));

    expect(MAX_TELEGRAM_ENV_FILE_BYTES).toBe(65536);
    expect(runtimeLiquidationReportsConfig(reportsEnv({ [ENV_FILE]: exact }))?.chatId).toBe("-1001234567890");
    expect(configError(reportsEnv({ [ENV_FILE]: oversized })).message).toBe(ENV_FILE + " exceeds 65536 bytes");
  });

  it("keeps secret values, paths and causes out of errors", () => {
    const secret = "SUPERSECRET";
    const badFile = writeFixture(
      "bad.env",
      "TELEGRAM_BOT_TOKEN=12345:" + secret + "/x\nTELEGRAM_CHAT_ID=@dummy_chat\n",
    );
    const errors = [
      configError(reportsEnv({ TELEGRAM_BOT_TOKEN: "1:" + secret + " x", TELEGRAM_CHAT_ID: "@dummy_chat" })),
      configError(reportsEnv({ [ENV_FILE]: badFile })),
      configError(reportsEnv({ [ENV_FILE]: join(root, secret + ".env") })),
    ];

    expect(errors.map((error) => error.message)).toStrictEqual([
      "TELEGRAM_BOT_TOKEN is invalid (expected <digits>:<letters, digits, _ or ->)",
      "TELEGRAM_BOT_TOKEN from LIQUIDATION_REPORTS_TELEGRAM_ENV_FILE is invalid (expected <digits>:<letters, digits, _ or ->)",
      "LIQUIDATION_REPORTS_TELEGRAM_ENV_FILE could not be read",
    ]);
    for (const error of errors) {
      expect(String(error.stack)).not.toContain(secret);
      expect(error.message).not.toContain(root);
      expect(error.cause).toBeUndefined();
    }
  });
});
