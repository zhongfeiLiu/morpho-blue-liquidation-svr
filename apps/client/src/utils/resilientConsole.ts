import { writeSync } from "node:fs";
import { format } from "node:util";

type WriteLine = (fd: number, line: string) => void;

const FD_BY_LEVEL = { log: 1, warn: 2, error: 2 } as const;

/**
 * Timestamps every console line and writes it straight to fd 1/2, dropping a
 * line that cannot be written.
 *
 * launchd points stdout/stderr at log files. When the disk fills, Node's file
 * stream reports ENOSPC as an 'error' event on the next tick; with no listener
 * that is an uncaught exception, the process exits, and launchd restarts it into
 * the same full disk -- a crash loop that stops liquidations over a log line.
 * Writing each line independently also lets logging resume by itself once space
 * is freed, whereas an errored stream stays destroyed until restart.
 */
export function installResilientConsole(
  target: Pick<Console, "log" | "warn" | "error"> = console,
  writeLine: WriteLine = writeSync,
  now: () => Date = () => new Date(),
) {
  let dropped = 0;
  for (const level of ["log", "warn", "error"] as const) {
    const fd = FD_BY_LEVEL[level];
    target[level] = (...args: unknown[]) => {
      try {
        writeLine(fd, `${format(now().toISOString(), ...args)}\n`);
      } catch {
        dropped++;
      }
    };
  }
  // Libraries that write to the streams directly get the same treatment.
  for (const stream of [process.stdout, process.stderr]) {
    stream.on("error", () => {
      dropped++;
    });
  }
  return { droppedLines: () => dropped };
}
