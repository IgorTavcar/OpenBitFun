export function createHost(player) {
  if (typeof window === "undefined") {
    return { call(name) { throw new Error(`No browser host for ${name}`); } };
  }
  window.addEventListener("hashchange", () => player.hostEvent("lab.route", location.hash));
  window.addEventListener("openbitfun-lab-exit-fullscreen", () => player.hostEvent("lab.exit-fullscreen", null));
  return {
    call(name, args) {
      return new Promise((resolve, reject) => {
        const unhandled = window.dispatchEvent(new CustomEvent("openbitfun-design-lab-call", {
          detail: { name, args: args ?? {}, resolve, reject },
          cancelable: true,
        }));
        if (unhandled) reject(new Error(`No Design Lab host for ${name}`));
      });
    },
  };
}
