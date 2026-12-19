/* Count only this actor's exact Native image inside its inherited test Job. */
#include "windows-owned-station.h"
#include <stdio.h>

int wmain(int argc, wchar_t **argv) {
    BOOL identities = argc == 4 && !wcscmp(argv[3], L"identities");
    if ((argc != 3 && !identities) || !owned_station(argv[1], argv[2])) return 3;
    wchar_t expected[MAX_PATH];
    DWORD n = GetFullPathNameW(L"app\\resources\\bin\\kcoder.exe", MAX_PATH, expected, NULL);
    if (!n || n >= MAX_PATH) return 4;
    union { JOBOBJECT_BASIC_PROCESS_ID_LIST list; BYTE data[8192]; } processes;
    if (!QueryInformationJobObject(NULL, JobObjectBasicProcessIdList, &processes,
        sizeof(processes), NULL) || processes.list.NumberOfAssignedProcesses != processes.list.NumberOfProcessIdsInList)
        return 5;
    unsigned count = 0;
    BOOL self = FALSE;
    for (DWORD i = 0; i < processes.list.NumberOfProcessIdsInList; i++) {
        DWORD pid = (DWORD)processes.list.ProcessIdList[i];
        if (pid == GetCurrentProcessId()) self = TRUE;
        HANDLE process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE, FALSE, pid);
        if (!process) continue;
        DWORD length = MAX_PATH;
        wchar_t image[MAX_PATH];
        if (QueryFullProcessImageNameW(process, 0, image, &length) && !_wcsicmp(image, expected) &&
            ordinary_process(process, argv[2]) && WaitForSingleObject(process, 0) == WAIT_TIMEOUT) {
            if (identities) {
                DWORD session;
                FILETIME start, stop, kernel, user;
                if (!ProcessIdToSessionId(pid, &session) || session != 0 ||
                    !GetProcessTimes(process, &start, &stop, &kernel, &user)) {
                    CloseHandle(process);
                    return 7;
                }
                printf("%lu:%llu\n", (unsigned long)pid,
                    ((ULONGLONG)start.dwHighDateTime << 32) | start.dwLowDateTime);
            }
            count++;
        }
        CloseHandle(process);
    }
    if (!self || count > 128) return 6;
    printf("%u\n", count);
    return 0;
}
