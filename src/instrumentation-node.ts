import { exit } from "node:process";

/** Keep Node-only process controls out of the Edge instrumentation bundle. */
export function exitProcess(code: number): never {
  exit(code);
}
