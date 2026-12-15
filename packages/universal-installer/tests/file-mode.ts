import { expect, vi } from "vitest";
import { chmodSync, openSync, statSync } from "node:fs";

// Windows 的 stat 不区分用户、组与其他人。保留真实文件操作，另核对完整的权限参数。
vi.mock("node:fs", { spy: true });

export function expectFileMode(path: string, mode: number, operation: "chmod" | "open" = "chmod") {
  if (operation === "open") {
    expect(openSync).toHaveBeenCalledWith(path, "wx", mode);
  } else {
    expect(chmodSync).toHaveBeenCalledWith(path, mode);
  }
  const mask = process.platform === "win32" ? 0o700 : 0o777;
  expect(statSync(path).mode & mask).toBe(mode & mask);
}
