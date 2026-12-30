/* Query the original file handle after a private, same-directory rename and removal. */
#define _WIN32_WINNT 0x0A000006
#include <windows.h>
#include <winternl.h>
#include <stdio.h>
#include <wchar.h>
#include "windows-owned-station.h"

/* Older MinGW headers omit the extended NT information class declared by windows-sys. */
#define RENAME_INFORMATION_EX ((FILE_INFORMATION_CLASS)65)
#define OPEN_SHARE (FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE)
#define CHECK(step, ok) do { if (!(ok)) { \
    DWORD error = GetLastError(); \
    printf("{\"step\":%d,\"win32\":%lu}\n", (step), (unsigned long)error); \
    return 1; \
} } while (0)

static BOOL rename_relative(HANDLE source, HANDLE parent, const WCHAR *name, BOOL replace) {
    union { FILE_RENAME_INFO header; BYTE storage[256]; } buffer = {0};
    FILE_RENAME_INFO *info = &buffer.header;
    size_t bytes = wcslen(name) * sizeof(WCHAR);
    if (bytes + sizeof(*info) > sizeof(buffer)) return FALSE;
    info->Flags = FILE_RENAME_FLAG_POSIX_SEMANTICS | (replace ? FILE_RENAME_FLAG_REPLACE_IF_EXISTS : 0);
    info->RootDirectory = parent;
    info->FileNameLength = (DWORD)bytes;
    memcpy(info->FileName, name, bytes);
    IO_STATUS_BLOCK io = {0};
    NTSTATUS status = NtSetInformationFile(source, &io, info, (ULONG)(sizeof(*info) + bytes), RENAME_INFORMATION_EX);
    if (status < 0) SetLastError(RtlNtStatusToDosError(status));
    return status >= 0;
}

static HANDLE open_leaf(const WCHAR *name, DWORD access, DWORD mode) {
    return CreateFileW(name, access, OPEN_SHARE, NULL, mode, FILE_FLAG_OPEN_REPARSE_POINT, NULL);
}

static BOOL create_marker(const WCHAR *name, BYTE byte, HANDLE *file) {
    *file = open_leaf(name, GENERIC_READ | GENERIC_WRITE | DELETE, CREATE_NEW);
    DWORD size = 0;
    return *file != INVALID_HANDLE_VALUE && WriteFile(*file, &byte, 1, &size, NULL) &&
        size == 1 && FlushFileBuffers(*file);
}

static BOOL read_marker(HANDLE file, BYTE expected) {
    BYTE byte = 0;
    DWORD size = 0;
    return ReadFile(file, &byte, 1, &size, NULL) && size == 1 && byte == expected;
}

static BOOL same_file(const BY_HANDLE_FILE_INFORMATION *a, const BY_HANDLE_FILE_INFORMATION *b) {
    return a->dwVolumeSerialNumber == b->dwVolumeSerialNumber &&
        a->nFileIndexHigh == b->nFileIndexHigh && a->nFileIndexLow == b->nFileIndexLow;
}

static BOOL missing(const WCHAR *leaf) {
    return GetFileAttributesW(leaf) == INVALID_FILE_ATTRIBUTES && GetLastError() == ERROR_FILE_NOT_FOUND;
}

int wmain(int argc, WCHAR **argv) {
    if (argc != 3 || !owned_station(argv[1], argv[2])) return 3;
    WCHAR root[MAX_PATH], cwd[MAX_PATH];
    DWORD n = GetEnvironmentVariableW(L"KCODER_E2E_ORDINARY_ROOT", root, MAX_PATH);
    if (!n || n >= MAX_PATH || GetCurrentDirectoryW(MAX_PATH, cwd) != n ||
        wcscmp(root, cwd) != 0 || wcsncmp(root, L"D:\\kcoder-installer-", 20) != 0) return 3;
    CHECK(1, CreateDirectoryW(L"owned-file-witness", NULL));
    CHECK(2, SetCurrentDirectoryW(L"owned-file-witness"));
    HANDLE parent = CreateFileW(L".", FILE_READ_ATTRIBUTES | FILE_ADD_FILE | FILE_TRAVERSE, OPEN_SHARE,
        NULL, OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT, NULL);
    CHECK(3, parent != INVALID_HANDLE_VALUE);
    HANDLE original, replacement;
    CHECK(4, create_marker(L"original.tmp", 'A', &original));
    HANDLE old = open_leaf(L"original.tmp", GENERIC_READ, OPEN_EXISTING);
    CHECK(5, old != INVALID_HANDLE_VALUE);
    BY_HANDLE_FILE_INFORMATION before, moved, overwritten, displaced, current, removed;
    CHECK(6, GetFileInformationByHandle(old, &before) && before.nNumberOfLinks == 1);
    CHECK(7, rename_relative(original, parent, L"published.dat", FALSE));
    CHECK(8, CloseHandle(original) && missing(L"original.tmp"));
    CHECK(9, GetFileInformationByHandle(old, &moved) && same_file(&before, &moved));
    CHECK(10, create_marker(L"replacement.tmp", 'B', &replacement));
    CHECK(11, rename_relative(replacement, parent, L"published.dat", TRUE));
    CHECK(12, GetFileInformationByHandle(old, &overwritten) && same_file(&before, &overwritten));
    CHECK(13, CloseHandle(replacement) && missing(L"replacement.tmp"));
    CHECK(14, GetFileInformationByHandle(old, &displaced) && same_file(&before, &displaced));
    CHECK(15, read_marker(old, 'A'));
    HANDLE reader = open_leaf(L"published.dat", GENERIC_READ, OPEN_EXISTING);
    CHECK(16, reader != INVALID_HANDLE_VALUE && GetFileInformationByHandle(reader, &current));
    CHECK(17, !same_file(&before, &current) && current.nNumberOfLinks == 1);
    HANDLE deleter = open_leaf(L"published.dat", DELETE | FILE_READ_ATTRIBUTES, OPEN_EXISTING);
    CHECK(18, deleter != INVALID_HANDLE_VALUE);
    FILE_DISPOSITION_INFO_EX disposition = { .Flags = FILE_DISPOSITION_FLAG_DELETE |
        FILE_DISPOSITION_FLAG_POSIX_SEMANTICS | FILE_DISPOSITION_FLAG_IGNORE_READONLY_ATTRIBUTE };
    CHECK(19, SetFileInformationByHandle(deleter, FileDispositionInfoEx, &disposition, sizeof(disposition)));
    CHECK(20, CloseHandle(deleter) && missing(L"published.dat"));
    CHECK(21, GetFileInformationByHandle(reader, &removed) && same_file(&current, &removed));
    CHECK(22, read_marker(reader, 'B'));
    CHECK(23, CloseHandle(reader) && CloseHandle(old) && CloseHandle(parent));
    printf("{\"step\":23,\"identityPreserved\":true,\"markersReadBack\":true,"
           "\"initial\":%lu,\"renamed\":%lu,\"overwritten\":%lu,\"afterWriterClose\":%lu,"
           "\"replacement\":%lu,\"removed\":%lu,\"namesAbsent\":true}\n",
           before.nNumberOfLinks, moved.nNumberOfLinks, overwritten.nNumberOfLinks,
           displaced.nNumberOfLinks, current.nNumberOfLinks, removed.nNumberOfLinks);
    return 0;
}
