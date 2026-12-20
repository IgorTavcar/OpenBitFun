import { platform } from "nsh";

/** The iPhone host reports an OS version. Headless NSH reports "0.0". */
export function nativeIOSPhone(): boolean {
  return platform.os === "ios" && platform.idiom === "phone" && platform.version !== "0.0";
}
