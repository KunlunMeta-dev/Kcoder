/* Observe only this process's synthetic windows on the private QA desktop. */
#include "windows-owned-station.h"
#include <stdio.h>

typedef struct {
    HWND host, dialog;
    unsigned enumerated;
} OwnedWindows;

static unsigned paints;

static LRESULT CALLBACK window_proc(HWND window, UINT message, WPARAM w, LPARAM l) {
    if (message == WM_PAINT) {
        PAINTSTRUCT paint;
        if (BeginPaint(window, &paint)) {
            paints++;
            EndPaint(window, &paint);
        }
        return 0;
    }
    return DefWindowProcW(window, message, w, l);
}

static INT_PTR CALLBACK dialog_proc(HWND window, UINT message, WPARAM w, LPARAM l) {
    (void)window;
    (void)w;
    (void)l;
    return message == WM_INITDIALOG;
}

static BOOL CALLBACK observe(HWND window, LPARAM data) {
    OwnedWindows *owned = (OwnedWindows *)data;
    if (window == owned->host) owned->enumerated |= 1u;
    if (window == owned->dialog) owned->enumerated |= 2u;
    return TRUE;
}

static BOOL matches(HWND window, const wchar_t *expected) {
    DWORD pid = 0;
    wchar_t name[64];
    return window && GetWindowThreadProcessId(window, &pid) == GetCurrentThreadId() &&
        pid == GetCurrentProcessId() && GetClassNameW(window, name, 64) && !_wcsicmp(name, expected);
}

static BOOL noninteractive(HDESK desktop) {
    BOOL input = TRUE;
    DWORD length;
    return GetUserObjectInformationW(desktop, UOI_IO, &input, sizeof(input), &length) &&
        length == sizeof(input) && !input;
}

int wmain(int argc, wchar_t **argv) {
    if (argc != 3 || !owned_station(argv[1], argv[2])) return 3;
    HDESK desktop = GetThreadDesktop(GetCurrentThreadId());
    if (!noninteractive(desktop)) return 4;
    STARTUPINFOW start = {0};
    GetStartupInfoW(&start);
    HINSTANCE instance = GetModuleHandleW(NULL);
    WNDCLASSW cls = { .lpfnWndProc = window_proc, .hInstance = instance,
        .lpszClassName = L"KCoderOwnedVisibilityProbe" };
    if (!RegisterClassW(&cls)) return 5;

    int status = 6;
    OwnedWindows owned = {0};
    owned.host = CreateWindowExW(WS_EX_NOACTIVATE, cls.lpszClassName, L"QA",
        WS_OVERLAPPEDWINDOW | WS_VISIBLE, 10, 10, 400, 300, NULL, NULL, instance, NULL);
    if (!matches(owned.host, cls.lpszClassName)) goto done;
    union { DLGTEMPLATE dialog; DWORD storage[32]; } layout;
    ZeroMemory(&layout, sizeof(layout));
    layout.dialog.style = WS_POPUP | WS_CAPTION | DS_MODALFRAME | WS_VISIBLE;
    layout.dialog.dwExtendedStyle = WS_EX_NOACTIVATE;
    layout.dialog.cx = 150;
    layout.dialog.cy = 96;
    owned.dialog = CreateDialogIndirectParamW(instance, &layout.dialog, owned.host, dialog_proc, 0);
    if (!matches(owned.dialog, L"#32770") || GetWindow(owned.dialog, GW_OWNER) != owned.host) goto done;
    HWND button = CreateWindowExW(0, L"Button", L"QA", WS_CHILD | WS_VISIBLE,
        10, 50, 70, 25, owned.dialog, (HMENU)1, instance, NULL);
    HWND edit = CreateWindowExW(0, L"Edit", L"QA", WS_CHILD | WS_VISIBLE,
        10, 10, 100, 25, owned.dialog, (HMENU)1001, instance, NULL);
    if (!matches(button, L"Button") || !matches(edit, L"Edit") ||
        !IsChild(owned.dialog, button) || !IsChild(owned.dialog, edit)) goto done;

    InvalidateRect(owned.host, NULL, FALSE);
    UpdateWindow(owned.host);
    if (!noninteractive(desktop) || !owned_station(argv[1], argv[2]) ||
        !EnumDesktopWindows(desktop, observe, (LPARAM)&owned)) goto done;
    HWND targets[] = { owned.host, owned.dialog, button, edit };
    unsigned style = 0, visible = 0, enabled = 0, positive = 0;
    for (unsigned i = 0; i < 4; ++i) {
        RECT rect;
        if (GetWindowLongPtrW(targets[i], GWL_STYLE) & WS_VISIBLE) style |= 1u << i;
        if (IsWindowVisible(targets[i])) visible |= 1u << i;
        if (IsWindowEnabled(targets[i])) enabled |= 1u << i;
        if (GetWindowRect(targets[i], &rect) && rect.right > rect.left && rect.bottom > rect.top)
            positive |= 1u << i;
    }
    printf("{\"privateDesktop\":true,\"input\":false,\"startupHidden\":%s,"
        "\"enumerated\":%u,\"visibleStyle\":%u,\"isVisible\":%u,"
        "\"enabled\":%u,\"positiveRect\":%u,\"painted\":%s}\n",
        (start.dwFlags & STARTF_USESHOWWINDOW) && start.wShowWindow == SW_HIDE ? "true" : "false",
        owned.enumerated, style, visible, enabled, positive, paints ? "true" : "false");
    status = 0;
done:
    if (owned.dialog && !DestroyWindow(owned.dialog)) status = 7;
    if (owned.host && !DestroyWindow(owned.host)) status = 7;
    if (!UnregisterClassW(cls.lpszClassName, instance)) status = 7;
    return status;
}
