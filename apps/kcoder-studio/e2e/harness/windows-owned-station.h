#pragma once
#include <windows.h>
#include <sddl.h>
#include <wchar.h>

static BOOL ordinary_process(HANDLE process, const wchar_t *expected) {
    HANDLE token;
    if (wcsncmp(expected, L"S-1-5-21-", 9) != 0 ||
        !OpenProcessToken(process, TOKEN_QUERY, &token)) return FALSE;
    PSID sid = NULL;
    TOKEN_ELEVATION elevation;
    DWORD length;
    union { TOKEN_USER user; BYTE bytes[1024]; } current;
    BOOL equal = GetTokenInformation(token, TokenElevation, &elevation, sizeof(elevation), &length) &&
        !elevation.TokenIsElevated && ConvertStringSidToSidW(expected, &sid) &&
        GetTokenInformation(token, TokenUser, &current, sizeof(current), &length) &&
        EqualSid(current.user.User.Sid, sid);
    if (sid) LocalFree(sid);
    CloseHandle(token);
    return equal;
}

static BOOL owned_station(const wchar_t *expected, const wchar_t *sid) {
    if (wcslen(expected) != 42 || wcsncmp(expected, L"KCoderE2E_", 10) != 0 ||
        wcsspn(expected + 10, L"0123456789abcdef") != 32 || !ordinary_process(GetCurrentProcess(), sid)) return FALSE;
    DWORD session, length;
    BOOL job;
    HWINSTA station = GetProcessWindowStation();
    HDESK desktop = GetThreadDesktop(GetCurrentThreadId());
    wchar_t name[128];
    USEROBJECTFLAGS flags;
    return ProcessIdToSessionId(GetCurrentProcessId(), &session) && session == 0 &&
        IsProcessInJob(GetCurrentProcess(), NULL, &job) && job && station && desktop &&
        GetUserObjectInformationW(station, UOI_NAME, name, sizeof(name), &length) &&
        wcscmp(name, expected) == 0 &&
        GetUserObjectInformationW(station, UOI_FLAGS, &flags, sizeof(flags), &length) &&
        !(flags.dwFlags & WSF_VISIBLE) &&
        GetUserObjectInformationW(desktop, UOI_NAME, name, sizeof(name), &length) &&
        wcscmp(name, L"Default") == 0;
}
