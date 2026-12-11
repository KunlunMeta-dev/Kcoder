import { beforeEach, describe, expect, it, vi } from "vitest";
const fixture = vi.hoisted(() => ({ platform: { OS: "web" }, dimensions: vi.fn(), nativeBytes: new Uint8Array([1, 2, 3]), opened: vi.fn() }));
vi.mock("react-native", () => ({ Platform: fixture.platform }));
vi.mock("./attachmentImageDimensions", () => ({ attachmentImageDimensions: fixture.dimensions }));
vi.mock("expo-file-system", () => ({ File: class {
  size = fixture.nativeBytes.length;
  constructor(uri: string) { fixture.opened(uri); }
  open() { return { offset: 0, readBytesSync(length: number) { return fixture.nativeBytes.slice(this.offset, this.offset + length); }, close() {} }; }
} }));
import { prepareAttachment } from "./prepareAttachment";
import { MAX_IMAGE_BYTES } from "../../../../shared/attachmentImagePolicy";

beforeEach(() => { fixture.platform.OS = "web"; fixture.dimensions.mockReset().mockResolvedValue({ width: 1920, height: 1080 }); fixture.opened.mockClear(); });
describe("shared attachment preparation", () => {
  it("preserves the exact large PNG bytes and transparency rather than recompressing to the direct-read limit", async () => {
    const blob = new Blob([new Uint8Array(300_000)], { type: "image/png" });
    const result = await prepareAttachment({ uri: "blob:picked", name: "diagram.png", size: 1, blob }, () => {});
    expect(result.blob).toBe(blob); expect(result.filename).toBe("diagram.png"); expect(result.mimeType).toBe("image/png");
    expect(result.size).toBe(blob.size);
    expect(await result.source.read(0, 3)).toEqual(new Uint8Array(3));
  });
  it("preserves an original file when the platform cannot decode a preview", async () => {
    fixture.dimensions.mockResolvedValue(null);
    const blob = new Blob(["HEIC fixture"], { type: "image/heic" });
    const result = await prepareAttachment({ uri: "blob:picked", name: "photo.heic", blob }, () => {});
    expect(result.blob).toBe(blob); expect(result.mimeType).toBe("image/heic");
  });
  it("checks actual image bytes, not misleading picker size, before decoding or uploading", async () => {
    await expect(prepareAttachment({ uri: "blob:picked", name: "image.JPG", size: 1,
      blob: new Blob([new Uint8Array(MAX_IMAGE_BYTES + 1)]) }, () => {})).rejects.toThrow("10 MiB");
    expect(fixture.dimensions).not.toHaveBeenCalled();
  });
  it.each([{ width: 8193, height: 2 }, { width: 6000, height: 4000 }])("rejects model-incompatible image dimensions %j", async dimensions => {
    fixture.dimensions.mockResolvedValue(dimensions);
    await expect(prepareAttachment({ uri: "blob:picked", name: "a.png", blob: new Blob([new Uint8Array([1])]) }, () => {})).rejects.toThrow("8192");
  });
  it("keeps native file bytes on the same path and uses the same admission", async () => {
    fixture.platform.OS = "android";
    const result = await prepareAttachment({ uri: "file:///selected.png", name: "selected.png", mimeType: "image/png", size: 999 }, () => {});
    expect(result.uri).toBe("file:///selected.png"); expect(result.size).toBe(3);
    expect(await result.source.read(1, 2)).toEqual(new Uint8Array([2, 3]));
    expect(fixture.opened).toHaveBeenCalledExactlyOnceWith("file:///selected.png");
  });
  it("checks the captured owner after asynchronous decoding", async () => {
    let current = true;
    fixture.dimensions.mockImplementation(async () => { current = false; return { width: 2, height: 2 }; });
    await expect(prepareAttachment({ uri: "blob:picked", name: "a.png", blob: new Blob([new Uint8Array([1])]) }, () => { if (!current) throw new Error("retired"); })).rejects.toThrow("retired");
  });
});
