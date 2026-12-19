/* Confirm only the secondary-window close dialog in the private QA desktop. */
#include "windows-owned-station.h"
#include <stdio.h>

typedef struct {
    DWORD pid;
    HWND dialog, button;
    unsigned top, visible, native, titled, dialogs, buttons, readable, keep, close;
} Observation;

static BOOL belongs(HWND window, DWORD pid) {
    DWORD actual = 0;
    return window && GetWindowThreadProcessId(window, &actual) && pid == actual && IsWindowVisible(window);
}

static BOOL CALLBACK button_candidate(HWND window, LPARAM data) {
    Observation *item = (Observation *)data;
    wchar_t type[48], label[96] = {0};
    DWORD_PTR size = 0;
    if (!belongs(window, item->pid) || !IsWindowEnabled(window) ||
        !GetClassNameW(window, type, 48) || _wcsicmp(type, L"Button"))
        return TRUE;
    item->buttons++;
    if (!SendMessageTimeoutW(window, WM_GETTEXT, 96, (LPARAM)label, SMTO_ABORTIFHUNG, 300, &size) || !size)
        return TRUE;
    item->readable++;
    if (label[0] == L'&') memmove(label, label + 1, wcslen(label) * sizeof(wchar_t));
    if (!wcscmp(label, L"Keep open") || !wcscmp(label, L"保留窗口")) item->keep++;
    if (!wcscmp(label, L"Close window") || !wcscmp(label, L"关闭窗口")) {
        item->close++;
        item->button = window;
    }
    return TRUE;
}

static BOOL CALLBACK dialog_candidate(HWND window, LPARAM data) {
    Observation *item = (Observation *)data;
    wchar_t type[48], title[96];
    DWORD pid = 0;
    if (!GetWindowThreadProcessId(window, &pid) || pid != item->pid) return TRUE;
    item->top++;
    if (!IsWindowVisible(window)) return TRUE;
    item->visible++;
    if (!GetClassNameW(window, type, 48) || wcscmp(type, L"#32770")) return TRUE;
    item->native++;
    if (!GetWindowTextW(window, title, 96) || wcscmp(title, L"KCoder Studio")) return TRUE;
    item->titled++;
    if (belongs(GetWindow(window, GW_OWNER), item->pid)) {
        item->dialogs++;
        item->dialog = window;
        EnumChildWindows(window, button_candidate, data);
    }
    return TRUE;
}

static BOOL single_prompt(Observation *item) {
    HDESK desktop = GetThreadDesktop(GetCurrentThreadId());
    return EnumDesktopWindows(desktop, dialog_candidate, (LPARAM)item) &&
        item->dialogs == 1 && item->keep == 1 && item->close == 1 && IsChild(item->dialog, item->button);
}

static BOOL valid_host(HANDLE host, DWORD pid, const wchar_t *sid, ULONGLONG *birth) {
    wchar_t image[MAX_PATH], expected[MAX_PATH];
    DWORD session, length = MAX_PATH;
    BOOL job;
    FILETIME started, stopped, kernel, user;
    DWORD size = GetFullPathNameW(L"app\\kcoder-studio.exe", MAX_PATH, expected, NULL);
    if (!size || size >= MAX_PATH || !ordinary_process(host, sid) ||
        !ProcessIdToSessionId(pid, &session) || session != 0 ||
        !IsProcessInJob(host, NULL, &job) || !job ||
        !QueryFullProcessImageNameW(host, 0, image, &length) || _wcsicmp(image, expected) ||
        !GetProcessTimes(host, &started, &stopped, &kernel, &user)) return FALSE;
    *birth = ((ULONGLONG)started.dwHighDateTime << 32) | started.dwLowDateTime;
    return WaitForSingleObject(host, 0) == WAIT_TIMEOUT;
}

int wmain(int argc, wchar_t **argv) {
    if ((argc < 3 || argc > 5) || !owned_station(argv[1], argv[2])) return 3;
    if (argc == 3) return 0;
    DWORD pid = wcstoul(argv[3], NULL, 10);
    HANDLE host = OpenProcess(PROCESS_QUERY_INFORMATION | SYNCHRONIZE, FALSE, pid);
    if (!host) return 4;
    ULONGLONG birth;
    int status = 5;
    if (!valid_host(host, pid, argv[2], &birth)) goto done;
    if (argc == 4) {
        printf("%llu\n", birth);
        status = 0;
        goto done;
    }
    if (_wcstoui64(argv[4], NULL, 10) != birth) goto done;
    status = 6;
    for (int i = 0; i < 50; ++i) {
        Observation item = { .pid = pid }, check = { .pid = pid };
        if (!single_prompt(&item)) {
            if (i == 49) {
                printf("%u %u %u %u %u %u %u %u %u\n", item.top, item.visible, item.native,
                    item.titled, item.dialogs, item.buttons, item.readable, item.keep, item.close);
            }
            Sleep(100);
            continue;
        }
        if (!single_prompt(&check) || item.button != check.button || item.dialog != check.dialog ||
            WaitForSingleObject(host, 0) != WAIT_TIMEOUT) { status = 7; break; }
        DWORD_PTR result;
        /* Never replay an input with an unknown outcome. */
        status = SendMessageTimeoutW(item.button, BM_CLICK, 0, 0, SMTO_ABORTIFHUNG, 2000, &result) ? 0 : 8;
        break;
    }
done:
    CloseHandle(host);
    return status;
}
