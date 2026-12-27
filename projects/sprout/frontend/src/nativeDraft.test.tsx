import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { nativeShell } from "./nativeShell.fixture";
import { watchNativeUpdates } from "./nativeUpdates";
import { SeatForm } from "./table/SeatForm";

let cleanup = async () => {};
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ version: "b2" })));
});
afterEach(async () => {
  await cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const seconds = (count: number) => act(async () => void (await vi.advanceTimersByTimeAsync(count * 1_000)));

async function open() {
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  const { bridge, sent, receive } = nativeShell();
  const stop = watchNativeUpdates(bridge, () => true);
  cleanup = async () => {
    stop();
    await act(async () => root.unmount());
    container.remove();
  };
  const close = () => root.render(null);
  await act(async () => root.render(
    <SeatForm action="Take my seat" askTableName={false} initialName="" initialAvatar="red-panda" onSubmit={async () => close()} />,
  ));
  await seconds(1);
  receive({ type: "assets.ready", version: "b2" });
  const type = (value: string) => act(async () => {
    const field = container.querySelector<HTMLInputElement>('input:not([type="radio"])')!;
    field.focus();
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
    field.blur();
  });
  return { container, type, applied: () => sent().filter(({ type }) => type === "assets.apply") };
}

test.each(["clear", "submit"])("an invite name that is typed but not sent holds the reload back until %s", async (how) => {
  const { container, type, applied } = await open();
  await type("Mei");
  await seconds(30);
  expect(applied()).toHaveLength(0);
  if (how === "clear") await type("");
  else await act(async () => container.querySelector<HTMLButtonElement>('button[type="submit"]')!.click());
  await seconds(14);
  expect(applied()).toHaveLength(1);
});

test("a picked buddy holds the reload back too", async () => {
  const { container, applied } = await open();
  await act(async () => container.querySelector<HTMLInputElement>('input[type="radio"]:not(:checked)')!.click());
  (document.activeElement as HTMLElement).blur();
  await seconds(30);
  expect(applied()).toHaveLength(0);
});
