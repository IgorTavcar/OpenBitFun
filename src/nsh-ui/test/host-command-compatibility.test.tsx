import { expect, test } from "nsh/test";
import { ObpCallError } from "../src/backendConnection";
import { installBackendConnection, invokeCommand } from "../src/bridge";
import { HostCommandUnavailableError, isCommandUnavailable } from "../src/hostCommands";
import { currentLocale } from "../src/i18n";
import { createJsonWireConnection } from "../src/jsonWireConnection";

test("phone routes an unknown command to the target and explains which device to update", async () => {
  const action = "get_token_usage_activity";
  const previous = currentLocale();
  currentLocale.set("zh-CN");
  try {
    for (const fleet of [false, true]) {
      const command = fleet ? "fleet_call" : action;
      let rejection = "";
      const wire = createJsonWireConnection({
        async ready() {
          return JSON.stringify({ version: "2.0.0", platform: "linux",
            ...(fleet ? { fleet: { protocol: 1, cursorState: {}, deviceId: "entry" } } : {}) });
        },
        async nextEvents() { return "[]"; },
        async invoke(sent, args) {
          expect(sent).toBe(command);
          if (fleet) {
            const request = JSON.parse(args).request;
            if (request.target === "current-device" && request.command === action) return JSON.stringify("available");
            expect(request).toMatchObject({ command: action, target: "second-device" });
          }
          throw new Error(rejection);
        },
      }, { kind: "mesh" });
      installBackendConnection(wire);
      const call = () => invokeCommand<never>(action, {}, { target: "second-device" }).catch((error: Error) => error);
      try {
        const frame = { code: fleet ? -32000 : -32003, message: "device diagnostic",
          data: { reason: "unknown_command", command, ...(fleet ? { unknownCommand: action } : {}) } };
        for (const oldOrNew of [
          "obp_error_v1:" + JSON.stringify(frame),
          `forbidden_for_scope: command '${action}' is unknown to this OpenBitFun backend version; update the backend or check the command name`,
          `command '${action}' is unknown to this OpenBitFun CLI peer host version; upgrade the peer host or check the command name`,
          `Command not found: ${action}`,
          `unsupported_in_native_host: ${action}`,
        ]) {
          rejection = oldOrNew;
          const error = await call();
          expect(error instanceof HostCommandUnavailableError).toBe(true);
          expect(error.message).toBe("目标设备暂不支持此功能。请更新该设备上的 OpenBitFun。");
          expect(isCommandUnavailable(error, action)).toBe(true);
          expect(isCommandUnavailable(error, "other_command")).toBe(false);
          if (oldOrNew.startsWith("obp_error_v1:")) {
            expect(error.cause instanceof ObpCallError).toBe(true);
            const cause = error.cause as ObpCallError;
            expect(cause.code).toBe(frame.code);
            expect(cause.message).toBe(frame.message);
            expect(cause.data).toEqual(frame.data);
          } else {
            expect((error.cause as Error).message).toBe(oldOrNew);
          }
        }
        if (fleet) {
          const wrapped = await invokeCommand<never>("fleet_call", { command: action, target: "second-device", args: {} })
            .catch((error: Error) => error);
          expect(isCommandUnavailable(wrapped, action)).toBe(true);
          const supported = await invokeCommand(action, {}, { target: "current-device" });
          expect(supported).toBe("available");
        }
        for (const data of [
          { reason: "permission_denied", command: action },
          { reason: "unknown_command", command: "other_command" },
        ]) {
          rejection = "obp_error_v1:" + JSON.stringify({ ...frame, message: `Command not found: ${action}`, data });
          const error = await call();
          expect(error instanceof ObpCallError).toBe(true);
          expect(isCommandUnavailable(error, action)).toBe(false);
        }
        for (const text of [
          `forbidden_for_scope: command '${action}' runs only for the backend owner on that machine`,
          "fleet_device_offline: second-device",
          "connection timed out",
          `unsupported_in_native_host: ${action} (no desktop shell is attached)`,
          "command 'other_command' is unknown to this OpenBitFun backend version",
          "obp_error_v1:malformed",
        ]) {
          rejection = text;
          expect((await call()).message).toBe(text);
        }
      } finally {
        wire.close();
      }
    }
  } finally {
    currentLocale.set(previous);
  }
});
