import { describe, expect, it } from "bun:test";
import { EventEmitter } from "node:events";
import { installProcessGuards } from "../src/process-guard";

function setup() {
  const proc = new EventEmitter();
  const logs: { message: string; error: unknown }[] = [];
  const exits: number[] = [];
  installProcessGuards(proc, { log: (message, error) => void logs.push({ message, error }), exit: (code) => void exits.push(code) });
  return { proc, logs, exits };
}

describe("installProcessGuards", () => {
  it("受け手のない reject は記録して、プロセスを止めずに続ける", () => {
    const { proc, logs, exits } = setup();
    const error = Object.assign(new Error("An API error occurred: msg_too_long"), { code: "slack_webapi_platform_error" });

    proc.emit("unhandledRejection", error);

    expect(logs).toEqual([{ message: "unhandled rejection; keeping banto running", error }]);
    expect(exits).toEqual([]);
  });

  it("捕まえられない例外は記録して、プロセスを終える", () => {
    const { proc, logs, exits } = setup();
    const error = new TypeError("cannot read properties of undefined");

    proc.emit("uncaughtException", error);

    expect(logs).toEqual([{ message: "uncaught exception; exiting so that systemd restarts banto", error }]);
    expect(exits).toEqual([1]);
  });
});
