import { expect, it, vi } from "vitest";
const fixture = vi.hoisted(() => ({ getSize: vi.fn() }));
vi.mock("react-native", () => ({ Image: { getSize: fixture.getSize } }));
import { attachmentImageDimensions } from "./attachmentImageDimensions.native";
it("cancellation settles a stalled native dimension read without waiting for its late result", async () => {
  let finish!: (value: {width: number; height: number}) => void;
  fixture.getSize.mockReturnValue(new Promise(resolve => { finish = resolve; }));
  const controller = new AbortController();
  const pending = attachmentImageDimensions(undefined, "file:///owned/photo.heic", controller.signal);
  controller.abort();
  await expect(pending).resolves.toBeNull();
  finish({ width: 100, height: 100 });
  expect(fixture.getSize).toHaveBeenCalledWith("file:///owned/photo.heic");
});
it("unsupported native codecs leave the original file available for attachment handling", async () => {
  fixture.getSize.mockRejectedValue(new Error("unsupported codec"));
  await expect(attachmentImageDimensions(undefined, "file:///owned/photo.heic")).resolves.toBeNull();
});
