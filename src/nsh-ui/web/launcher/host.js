export function createHost(player) {
  const launcher = globalThis.ObfWebLauncher.createLauncher(window, view => player.hostEvent("launcher.view", view));
  return {
    async call(name, action) {
      switch (name) {
        case "launcher.load": return launcher.snapshot();
        case "launcher.action":
          await launcher.dispatch(action);
          return null;
        default: throw new Error(`Unrecognized launcher host command ${name}`);
      }
    },
  };
}
