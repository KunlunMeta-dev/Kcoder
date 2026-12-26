/* Writes a synthetic PNG only inside the exact noninteractive QA clipboard. */
#define COBJMACROS
#include <windows.h>
#include <sddl.h>
#include <stdio.h>
#include <wchar.h>
#include <wincodec.h>

#include "windows-owned-station.h"

static HGLOBAL synthetic_png(const wchar_t *leaf, DWORD *length) {
    if (wcslen(leaf) != 11 || wcsncmp(leaf, L"owned-", 6) != 0 ||
        leaf[6] < L'1' || leaf[6] > L'3' || wcscmp(leaf + 7, L".png") != 0) return NULL;
    HANDLE file = CreateFileW(leaf, GENERIC_READ, FILE_SHARE_READ, NULL, OPEN_EXISTING,
        FILE_FLAG_OPEN_REPARSE_POINT, NULL);
    if (file == INVALID_HANDLE_VALUE) return NULL;
    BY_HANDLE_FILE_INFORMATION facts;
    HGLOBAL memory = NULL;
    if (GetFileInformationByHandle(file, &facts) && facts.nNumberOfLinks == 1 &&
        !(facts.dwFileAttributes & (FILE_ATTRIBUTE_REPARSE_POINT | FILE_ATTRIBUTE_DIRECTORY)) &&
        facts.nFileSizeHigh == 0 && facts.nFileSizeLow >= 8 && facts.nFileSizeLow <= 12 * 1024 * 1024) {
        *length = facts.nFileSizeLow;
        memory = GlobalAlloc(GMEM_MOVEABLE, *length);
        BYTE *data = memory ? GlobalLock(memory) : NULL;
        DWORD read = 0;
        const BYTE png[] = {0x89, 'P', 'N', 'G', 0x0d, 0x0a, 0x1a, 0x0a};
        BOOL valid = data && ReadFile(file, data, *length, &read, NULL) && read == *length &&
            memcmp(data, png, sizeof(png)) == 0;
        if (data) GlobalUnlock(memory);
        if (memory && !valid) { GlobalFree(memory); memory = NULL; }
    }
    CloseHandle(file);
    return memory;
}

static HGLOBAL png_to_dib(HGLOBAL png, DWORD length, DWORD *dib_length) {
    HGLOBAL memory = NULL;
    IWICImagingFactory *factory = NULL;
    IWICStream *stream = NULL;
    IWICBitmapDecoder *decoder = NULL;
    IWICBitmapFrameDecode *frame = NULL;
    IWICFormatConverter *converter = NULL;
    BYTE *input = GlobalLock(png);
    HRESULT initialized = CoInitializeEx(NULL, COINIT_MULTITHREADED);
    UINT width = 0, height = 0, stride = 0;
    if (input && SUCCEEDED(initialized) &&
        SUCCEEDED(CoCreateInstance(&CLSID_WICImagingFactory, NULL, CLSCTX_INPROC_SERVER,
            &IID_IWICImagingFactory, (void **)&factory)) &&
        SUCCEEDED(IWICImagingFactory_CreateStream(factory, &stream)) &&
        SUCCEEDED(IWICStream_InitializeFromMemory(stream, input, length)) &&
        SUCCEEDED(IWICImagingFactory_CreateDecoderFromStream(factory, (IStream *)stream,
            NULL, WICDecodeMetadataCacheOnLoad, &decoder)) &&
        SUCCEEDED(IWICBitmapDecoder_GetFrame(decoder, 0, &frame)) &&
        SUCCEEDED(IWICBitmapFrameDecode_GetSize(frame, &width, &height)) &&
        width > 0 && height > 0 && width <= 8192 && height <= 8192 &&
        (ULONGLONG)width * height <= 16 * 1024 * 1024 &&
        SUCCEEDED(IWICImagingFactory_CreateFormatConverter(factory, &converter)) &&
        SUCCEEDED(IWICFormatConverter_Initialize(converter, (IWICBitmapSource *)frame,
            &GUID_WICPixelFormat32bppBGRA, WICBitmapDitherTypeNone, NULL, 0,
            WICBitmapPaletteTypeCustom))) {
        stride = width * 4;
        const DWORD pixel_bytes = stride * height;
        *dib_length = sizeof(BITMAPINFOHEADER) + pixel_bytes;
        memory = GlobalAlloc(GMEM_MOVEABLE | GMEM_ZEROINIT, *dib_length);
        BITMAPINFOHEADER *header = memory ? GlobalLock(memory) : NULL;
        BOOL converted = FALSE;
        if (header) {
            header->biSize = sizeof(*header);
            header->biWidth = (LONG)width;
            header->biHeight = -(LONG)height;
            header->biPlanes = 1;
            header->biBitCount = 32;
            header->biCompression = BI_RGB;
            header->biSizeImage = pixel_bytes;
            converted = SUCCEEDED(IWICFormatConverter_CopyPixels(converter, NULL,
                stride, pixel_bytes, (BYTE *)(header + 1)));
            GlobalUnlock(memory);
        }
        if (memory && !converted) { GlobalFree(memory); memory = NULL; }
    }
    if (converter) IWICFormatConverter_Release(converter);
    if (frame) IWICBitmapFrameDecode_Release(frame);
    if (decoder) IWICBitmapDecoder_Release(decoder);
    if (stream) IWICStream_Release(stream);
    if (factory) IWICImagingFactory_Release(factory);
    if (SUCCEEDED(initialized)) CoUninitialize();
    if (input) GlobalUnlock(png);
    return memory;
}

int wmain(int argc, wchar_t **argv) {
    if ((argc != 3 && argc != 4 && argc != 5) ||
        (argc == 5 && wcscmp(argv[4], L"dib") != 0) ||
        !owned_station(argv[1], argv[2])) {
        fputs("OWNED_CLIPBOARD_SCOPE_UNAVAILABLE\n", stderr);
        return 3;
    }
    if (argc == 3) {
        puts("{\"ownedStation\":true,\"stationVisible\":false,\"session\":0,\"inJob\":true,\"ordinarySid\":true}");
        return 0;
    }
    DWORD length = 0;
    HGLOBAL image = synthetic_png(argv[3], &length);
    if (!image) return 2;
    DWORD dib_length = 0;
    HGLOBAL dib = argc == 5 ? png_to_dib(image, length, &dib_length) : NULL;
    if (argc == 5 && !dib) {
        GlobalFree(image);
        fputs("OWNED_CLIPBOARD_DIB_CONVERSION_FAILED\n", stderr);
        return 5;
    }
    HWND window = CreateWindowExW(0, L"STATIC", L"Owned clipboard image", 0,
        0, 0, 0, 0, HWND_MESSAGE, NULL, GetModuleHandleW(NULL), NULL);
    UINT png = RegisterClipboardFormatW(L"PNG");
    BOOL png_copied = FALSE, dib_copied = FALSE;
    if (window && png && OpenClipboard(window)) {
        if (EmptyClipboard()) {
            png_copied = SetClipboardData(png, image) != NULL;
            dib_copied = dib && SetClipboardData(CF_DIB, dib) != NULL;
        }
        CloseClipboard();
    }
    if (window) DestroyWindow(window);
    if (!png_copied) GlobalFree(image);
    if (dib && !dib_copied) GlobalFree(dib);
    if (!png_copied || (argc == 5 && !dib_copied)) {
        fputs("OWNED_CLIPBOARD_WRITE_FAILED\n", stderr);
        return 4;
    }
    printf("{\"bytes\":%lu,\"dibBytes\":%lu,\"sequence\":%lu}\n",
        length, dib_length, GetClipboardSequenceNumber());
    return 0;
}
