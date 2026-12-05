import { renderToStaticMarkup } from "react-dom/server";
import { createBridgeApi } from "@mach-bim/desktop-preload";
import { expect, it, vi } from "vitest";
import { CurrentProjectStore } from "../current-project.js";
import { PreferencesStore } from "../preferences-store.js";
import { InboxPanel } from "./InboxPanel.js";
import { InboxController } from "./inbox-controller.js";

const hooks = vi.hoisted(() => ({
  effects: [] as Array<() => (() => void) | void>,
  setController: vi.fn(),
}));

// Exercise the setup/cleanup/setup sequence without claiming DOM or Electron coverage.
vi.mock("react", async (importOriginal) => ({
  ...await importOriginal<typeof import("react")>(),
  useEffect: (setup: () => (() => void) | void) => hooks.effects.push(setup),
  useState: () => [null, hooks.setController],
}));

it("creates a usable controller after effect cleanup and replay, and disposes each instance", async () => {
  const bridge = createBridgeApi({ invoke: vi.fn() }, { rendererSessionId: "test-session" });
  const getNotifications = vi.fn().mockRejectedValue(new Error("offline"));
  const api = { shared: { ...bridge.shared, getNotifications } };
  renderToStaticMarkup(<InboxPanel api={api} events={{ subscribe: vi.fn() }} project={new CurrentProjectStore()} preferences={new PreferencesStore()} />);
  const setup = hooks.effects[0]!;
  const cleanup = setup();
  const first: unknown = hooks.setController.mock.calls[0]![0];
  expect(first).toBeInstanceOf(InboxController);
  cleanup?.();
  const replayCleanup = setup();
  const second: unknown = hooks.setController.mock.calls[1]![0];
  expect(second).toBeInstanceOf(InboxController);
  expect(second).not.toBe(first);
  expect(getNotifications).not.toHaveBeenCalled();
  if (!(first instanceof InboxController) || !(second instanceof InboxController)) throw new Error("missing controller");
  // The start-up load is deferred a microtask: only the surviving controller performs it.
  await first.open();
  expect(getNotifications).toHaveBeenCalledTimes(1);
  await second.open();
  expect(getNotifications).toHaveBeenCalledTimes(1);
  replayCleanup?.();
  await second.reload();
  expect(getNotifications).toHaveBeenCalledTimes(1);
});
