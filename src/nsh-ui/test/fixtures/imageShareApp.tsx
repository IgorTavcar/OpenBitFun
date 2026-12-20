import { host } from "nsh";
import "./installObpSocket";
import { createMobileShell } from "../../../apps/mobile-nsh/src/mobileShell";
import { installWindowShell } from "../../src/bridge";
import "../../App";

installWindowShell(createMobileShell({
  share: {
    available: () => host.call<boolean>("openbitfun.shareAvailable", {}),
    show: content => host.call<{ action: "shared" | "dismissed" }>("openbitfun.shareShow", content),
  },
}));
