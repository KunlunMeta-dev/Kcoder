/* Measure a single verified stdio Native child on the private QA station.
 * Emit counters only. Creation time is used by the actor to pin the process. */
#include "windows-owned-station.h"
#include <psapi.h>
#include <stdio.h>

static BOOL shared_job(DWORD pid) {
    union { JOBOBJECT_BASIC_PROCESS_ID_LIST list; BYTE data[8192]; } processes;
    if (!QueryInformationJobObject(NULL, JobObjectBasicProcessIdList, &processes,
        sizeof(processes), NULL) || processes.list.NumberOfAssignedProcesses != processes.list.NumberOfProcessIdsInList)
        return FALSE;
    BOOL self = FALSE, target = FALSE;
    for (DWORD i = 0; i < processes.list.NumberOfProcessIdsInList; ++i) {
        ULONG_PTR current = processes.list.ProcessIdList[i];
        if (current == GetCurrentProcessId()) self = TRUE;
        if (current == pid) target = TRUE;
    }
    return self && target && pid != GetCurrentProcessId();
}

static ULONGLONG ticks(FILETIME time) {
    return ((ULONGLONG)time.dwHighDateTime << 32) | time.dwLowDateTime;
}

int wmain(int argc, wchar_t **argv) {
    if ((argc != 4 && argc != 5) || !owned_station(argv[1], argv[2])) return 3;
    if (!*argv[3] || wcsspn(argv[3], L"0123456789") != wcslen(argv[3]) || wcslen(argv[3]) > 10) return 4;
    DWORD pid = wcstoul(argv[3], NULL, 10);
    DWORD session;
    if (!pid || !shared_job(pid) || !ProcessIdToSessionId(pid, &session) || session != 0) return 5;
    HANDLE child = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE, FALSE, pid);
    if (!child) return 6;
    int code = 7;
    wchar_t path[MAX_PATH], expected[MAX_PATH];
    DWORD length = MAX_PATH, handles;
    DWORD n = GetFullPathNameW(L"kcoder.exe", MAX_PATH, expected, NULL);
    FILETIME birth, stop, kernel, user;
    PROCESS_MEMORY_COUNTERS_EX memory = {0};
    memory.cb = sizeof(memory);
    IO_COUNTERS io;
    if (!n || n >= MAX_PATH || !ordinary_process(child, argv[2]) ||
        !QueryFullProcessImageNameW(child, 0, path, &length) || _wcsicmp(path, expected) ||
        !GetProcessTimes(child, &birth, &stop, &kernel, &user)) goto done;
    if (argc == 5 && (wcslen(argv[4]) < 16 || wcslen(argv[4]) > 20 ||
        wcsspn(argv[4], L"0123456789") != wcslen(argv[4]) || _wcstoui64(argv[4], NULL, 10) != ticks(birth)))
        goto done;
    if (!GetProcessHandleCount(child, &handles) || !GetProcessIoCounters(child, &io) ||
        !GetProcessMemoryInfo(child, (PROCESS_MEMORY_COUNTERS *)&memory, sizeof(memory)) ||
        !shared_job(pid) || WaitForSingleObject(child, 0) != WAIT_TIMEOUT) goto done;
    printf("%llu %lu %llu %llu %llu %llu %llu %llu %llu\n", ticks(birth), (unsigned long)handles,
        (ULONGLONG)memory.PrivateUsage, (ULONGLONG)memory.WorkingSetSize,
        (ticks(kernel) + ticks(user)) / 10000, io.ReadOperationCount, io.WriteOperationCount,
        io.ReadTransferCount, io.WriteTransferCount);
    code = 0;
done:
    CloseHandle(child);
    return code;
}
