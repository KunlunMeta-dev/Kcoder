import React from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { LoaderCircle } from "lucide-react-native";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const animation = vi.hoisted(() => ({ allowed: true, start: vi.fn(), stop: vi.fn(), reset: vi.fn(), timing: vi.fn(), loop: vi.fn() }));
vi.mock("./useTextAnimationAllowed", () => ({ useTextAnimationAllowed: () => animation.allowed }));
vi.mock("react-native", () => ({
  Animated: { View: "animated-view", Value: class {
    setValue = animation.reset;
    interpolate() { return "rotation"; }
  }, timing: animation.timing, loop: animation.loop },
  Easing: { linear: "linear" }, Platform: { OS: "android" },
}));
vi.mock("lucide-react-native", () => ({ LoaderCircle: "loader-circle" }));
import { ProcessingSpinner } from "./ProcessingSpinner";

let view: ReactTestRenderer | undefined;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.clearAllMocks(); animation.allowed = true;
  animation.loop.mockReturnValue({ start: animation.start, stop: animation.stop });
});
afterEach(async () => { await act(async () => view?.unmount()); view = undefined; vi.unstubAllGlobals(); });

it("animates the Lucide glyph with native timing and stops when unmounted", async () => {
  await act(async () => { view = create(<ProcessingSpinner color="gray" />); });
  expect(view!.root.findByType(LoaderCircle).props).toMatchObject({ color: "gray", size: 20 });
  expect(animation.timing).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ duration: 1000, useNativeDriver: true, easing: "linear" }));
  expect(animation.start).toHaveBeenCalledOnce();
  await act(async () => view!.unmount()); view = undefined;
  expect(animation.stop).toHaveBeenCalledOnce(); expect(animation.reset).toHaveBeenCalledWith(0);
});

it("keeps a static glyph for reduced motion or background state and resumes without another timer", async () => {
  animation.allowed = false;
  await act(async () => { view = create(<ProcessingSpinner color="gray" />); });
  expect(animation.start).not.toHaveBeenCalled();
  expect(view!.root.findByType(LoaderCircle)).toBeTruthy();
  animation.allowed = true;
  await act(async () => view!.update(<ProcessingSpinner color="gray" />));
  expect(animation.start).toHaveBeenCalledOnce();
  animation.allowed = false;
  await act(async () => view!.update(<ProcessingSpinner color="gray" />));
  expect(animation.stop).toHaveBeenCalledOnce(); expect(animation.reset).toHaveBeenCalledWith(0);
});
