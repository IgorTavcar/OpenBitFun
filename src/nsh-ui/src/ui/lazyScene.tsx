// Thin lazy-component wrapper for non-boot scenes and modals so
// `nsh package --target web` splits them into on-demand chunks out of `app.js`.

import { signal, Text, View, type JSX } from "nsh";
import { tr } from "../i18n";
import { Button } from "./primitives";
import { palette, space, textStyle } from "../theme";

export type LazyComponent<P> = (props: P) => JSX.Element;

export interface LazySceneOptions {
  /** Modal/overlay chunks render nothing while loading so they never disrupt parent flex layout. */
  overlay?: boolean;
}

export function createLazyScene<P>(
  load: () => Promise<LazyComponent<P>>,
  options?: LazySceneOptions,
): {
  Component: LazyComponent<P>;
  preload: () => Promise<LazyComponent<P> | null>;
  ready: () => boolean;
} {
  const loaded = signal<{ fn: LazyComponent<P> } | null>(null);
  const failed = signal(false);
  let inFlight: Promise<LazyComponent<P> | null> | null = null;

  function preload(): Promise<LazyComponent<P> | null> {
    const ready = loaded();
    if (ready) return Promise.resolve(ready.fn);
    if (!inFlight) {
      failed.set(false);
      inFlight = load()
        .then(fn => {
          loaded.set({ fn });
          return fn;
        })
        .catch(error => {
          inFlight = null;
          failed.set(true);
          console.error(
            "Failed to load lazy scene chunk:",
            error instanceof Error ? (error.stack || error.message) : error,
          );
          return null;
        });
    }
    return inFlight;
  }

  function Component(props: P): JSX.Element {
    if (!loaded()) void preload();
    const fallback = options?.overlay
      ? null
      : (
          <View style={{ padding: space.lg, gap: space.sm, alignItems: "center" }}>
            <Text style={{ ...textStyle("body"), color: palette().textSecondary }}>
              {tr(failed() ? "common.sceneLoadFailed" : "common.loading")}
            </Text>
            <If when={failed()}>
              <Button label={tr("common.retry")} variant="secondary" onPress={() => void preload()} />
            </If>
          </View>
        );
    return (
      <If when={loaded()} else={fallback}>
        {entry => entry().fn(props)}
      </If>
    );
  }

  return { Component, preload, ready: () => loaded() !== null };
}
