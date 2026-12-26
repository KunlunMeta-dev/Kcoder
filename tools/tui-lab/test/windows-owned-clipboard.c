/* Test-only private window station clipboard witness. Never print clipboard contents. */
#ifndef UNICODE
#define UNICODE
#endif
#include <windows.h>
#include <sddl.h>
#include <stdio.h>
#include <string.h>
#include <wchar.h>

static BOOL valid_station_name(const wchar_t *name) {
    const wchar_t prefix[] = L"KCoderE2E_";
    const size_t prefix_length = (sizeof(prefix) / sizeof(prefix[0])) - 1;
    return wcslen(name) == prefix_length + 32 &&
           wcsncmp(name, prefix, prefix_length) == 0 &&
           wcsspn(name + prefix_length, L"0123456789abcdef") == 32;
}

static BOOL same_ordinary_sid(const wchar_t *expected) {
    if (wcsncmp(expected, L"S-1-5-21-", 9) != 0) return FALSE;
    HANDLE token = NULL;
    if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &token)) return FALSE;
    BOOL same = FALSE;
    PSID expected_sid = NULL;
    TOKEN_ELEVATION elevation;
    TOKEN_USER *user = NULL;
    DWORD needed = 0;
    if (!GetTokenInformation(token, TokenElevation, &elevation, sizeof(elevation), &needed) ||
        elevation.TokenIsElevated || !ConvertStringSidToSidW(expected, &expected_sid)) goto done;
    GetTokenInformation(token, TokenUser, NULL, 0, &needed);
    if (needed == 0 || needed > 1024) goto done;
    user = LocalAlloc(LMEM_FIXED, needed);
    if (user && GetTokenInformation(token, TokenUser, user, needed, &needed)) {
        same = EqualSid(user->User.Sid, expected_sid);
    }
done:
    if (user) LocalFree(user);
    if (expected_sid) LocalFree(expected_sid);
    CloseHandle(token);
    return same;
}

static BOOL owns_clipboard_scope(const wchar_t *station_name, const wchar_t *sid) {
    if (!valid_station_name(station_name)) return FALSE;
    DWORD session = 0, length = 0;
    BOOL in_job = FALSE;
    if (!ProcessIdToSessionId(GetCurrentProcessId(), &session) || session != 0 ||
        !IsProcessInJob(GetCurrentProcess(), NULL, &in_job) || !in_job || !same_ordinary_sid(sid)) return FALSE;
    const HWINSTA station = GetProcessWindowStation();
    const HDESK desktop = GetThreadDesktop(GetCurrentThreadId());
    wchar_t actual[128] = {0};
    USEROBJECTFLAGS flags;
    if (!station || !desktop ||
        !GetUserObjectInformationW(station, UOI_NAME, actual, sizeof(actual), &length) ||
        wcscmp(actual, station_name) != 0 ||
        !GetUserObjectInformationW(station, UOI_FLAGS, &flags, sizeof(flags), &length) ||
        (flags.dwFlags & WSF_VISIBLE) != 0) return FALSE;
    return GetUserObjectInformationW(desktop, UOI_NAME, actual, sizeof(actual), &length) &&
           wcscmp(actual, L"Default") == 0;
}

static BOOL set_text(const wchar_t *value) {
    const size_t size = (wcslen(value) + 1) * sizeof(*value);
    HGLOBAL memory = GlobalAlloc(GMEM_MOVEABLE, size);
    if (!memory) return FALSE;
    void *buffer = GlobalLock(memory);
    if (!buffer) {
        GlobalFree(memory);
        return FALSE;
    }
    memcpy(buffer, value, size);
    GlobalUnlock(memory);
    const BOOL copied = EmptyClipboard() && SetClipboardData(CF_UNICODETEXT, memory) != NULL;
    if (!copied) GlobalFree(memory);
    return copied;
}

static BOOL matches_text(const wchar_t *expected) {
    const HGLOBAL memory = GetClipboardData(CF_UNICODETEXT);
    const size_t size = memory ? GlobalSize(memory) : 0;
    if (size < sizeof(wchar_t) || size > 64 * 1024) return FALSE;
    const wchar_t *value = GlobalLock(memory);
    if (!value) return FALSE;
    const size_t expected_length = wcslen(expected);
    const BOOL matched = size / sizeof(*value) > expected_length &&
        wmemcmp(value, expected, expected_length) == 0 && value[expected_length] == L'\0';
    GlobalUnlock(memory);
    return matched;
}

int wmain(int argc, wchar_t **argv) {
    if (argc < 4 || !owns_clipboard_scope(argv[2], argv[3])) {
        fputs("OWNED_CLIPBOARD_SCOPE_UNAVAILABLE\n", stderr);
        return 3;
    }
    if (argc == 4 && wcscmp(argv[1], L"probe") == 0) {
        puts("OWNED_CLIPBOARD_SCOPE_CONFIRMED");
        return 0;
    }
    if (argc != 5 || wcsncmp(argv[4], L"KCODER_OWNED_TUI_", 17) != 0 || wcslen(argv[4]) > 128) return 2;
    const BOOL write = wcscmp(argv[1], L"set") == 0;
    if (!write && wcscmp(argv[1], L"match") != 0) return 2;
    const HWND owner = CreateWindowExW(0, L"STATIC", L"KCoder owned test", 0,
        0, 0, 0, 0, HWND_MESSAGE, NULL, GetModuleHandleW(NULL), NULL);
    if (!owner) return 4;
    BOOL matched = FALSE;
    if (OpenClipboard(owner)) {
        matched = write ? set_text(argv[4]) : matches_text(argv[4]);
        CloseClipboard();
    }
    DestroyWindow(owner);
    if (matched) puts(write ? "OWNED_CLIPBOARD_SEEDED" : "OWNED_CLIPBOARD_MATCHED");
    return matched ? 0 : 4;
}
