import { mount, Text } from "nsh";
import { createLazyScene } from "../../src/ui/lazyScene";

let attempts = 0;
const { Component } = createLazyScene(async () => {
  if (++attempts === 1) throw new Error("simulated load failure");
  return () => <Text>Scene is ready</Text>;
});

mount(Component);
