param(
    [Parameter(Mandatory = $true)][string]$Source,
    [Parameter(Mandatory = $true)][string]$Destination
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

# Win32's verbatim path prefix also works in Windows PowerShell's legacy .NET host.
Add-Type -ReferencedAssemblies 'System.Web.Extensions' -TypeDefinition @"
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Web.Script.Serialization;
using Microsoft.Win32.SafeHandles;

public static class KcoderPayloadFiles {
    const uint Invalid = 0xffffffff, Directory = 0x10, ReparsePoint = 0x400;

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct FindData {
        public uint Attributes;
        public uint CreationLow, CreationHigh, AccessLow, AccessHigh, WriteLow, WriteHigh;
        public uint SizeHigh, SizeLow, Reserved0, Reserved1;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)] public string Name;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 14)] public string AlternateName;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct FileInformation {
        public uint Attributes;
        public uint CreationLow, CreationHigh, AccessLow, AccessHigh, WriteLow, WriteHigh;
        public uint VolumeSerial, SizeHigh, SizeLow, Links, FileIndexHigh, FileIndexLow;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct AttributeData {
        public uint Attributes;
        public uint CreationLow, CreationHigh, AccessLow, AccessHigh, WriteLow, WriteHigh;
        public uint SizeHigh, SizeLow;
    }

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
    static extern uint GetFullPathNameW(string path, uint capacity, StringBuilder buffer, IntPtr filePart);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
    static extern uint GetFileAttributesW(string path);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
    static extern bool GetFileAttributesExW(string path, int level, out AttributeData data);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
    static extern IntPtr FindFirstFileW(string path, out FindData data);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
    static extern bool FindNextFileW(IntPtr handle, out FindData data);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool FindClose(IntPtr handle);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
    static extern SafeFileHandle CreateFileW(string path, uint access, uint share, IntPtr security,
        uint disposition, uint flags, IntPtr template);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
    static extern uint GetFinalPathNameByHandleW(SafeFileHandle handle, StringBuilder buffer, uint capacity, uint flags);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool GetFileInformationByHandle(SafeFileHandle handle, out FileInformation information);

    static int RootLength(string path) {
        if (path.Length >= 3 && Char.IsLetter(path[0]) && path[1] == ':' && path[2] == '\\') return 3;
        if (path.StartsWith(@"\\", StringComparison.Ordinal) && path.Length > 2 && path[2] != '.' && path[2] != '?') {
            int server = path.IndexOf('\\', 2);
            int share = server < 0 ? -1 : path.IndexOf('\\', server + 1);
            if (server > 2 && share > server + 1) return share + 1;
        }
        throw new InvalidOperationException("An absolute drive or UNC directory is required.");
    }

    public static string Normalize(string path) {
        if (path.StartsWith(@"\\?\UNC\", StringComparison.OrdinalIgnoreCase)) path = @"\\" + path.Substring(8);
        else if (path.StartsWith(@"\\?\", StringComparison.Ordinal)) path = path.Substring(4);
        if (path.IndexOfAny(new [] { '"', '\r', '\n' }) >= 0) throw new InvalidOperationException("Unsafe payload path.");
        RootLength(path);
        var buffer = new StringBuilder(32768);
        uint length = GetFullPathNameW(path, (uint)buffer.Capacity, buffer, IntPtr.Zero);
        if (length == 0 || length >= buffer.Capacity) throw new Win32Exception();
        string full = buffer.ToString();
        if (full.Length <= RootLength(full)) throw new InvalidOperationException("A volume root is not an installation directory.");
        return full.TrimEnd('\\');
    }

    static string Extended(string path) {
        return path.StartsWith(@"\\", StringComparison.Ordinal) ? @"\\?\UNC\" + path.Substring(2) : @"\\?\" + path;
    }

    static uint Attributes(string path) {
        uint value = GetFileAttributesW(Extended(path));
        if (value != Invalid) return value;
        int error = Marshal.GetLastWin32Error();
        if (error == 2 || error == 3) return Invalid;
        throw new Win32Exception(error);
    }

    static void CheckDirectoryPath(string path) {
        string requested = Extended(path);
        using (SafeFileHandle handle = CreateFileW(requested, 0, 7, IntPtr.Zero, 3, 0x02200000, IntPtr.Zero)) {
            FileInformation info;
            if (handle.IsInvalid || !GetFileInformationByHandle(handle, out info)) throw new Win32Exception();
            if ((info.Attributes & (Directory | ReparsePoint)) != Directory)
                throw new InvalidOperationException("Payload directory is redirected or not a directory.");
            // An ordinary account can reach its owned directory through a parent
            // whose metadata it cannot read. A normalized handle path establishes
            // that no ancestor redirected the requested spelling.
            var finalPath = new StringBuilder(32768);
            uint length = GetFinalPathNameByHandleW(handle, finalPath, (uint)finalPath.Capacity, 0);
            if (length > 0 && length < finalPath.Capacity &&
                String.Equals(finalPath.ToString(), requested, StringComparison.OrdinalIgnoreCase)) return;
        }
        // DOS short names and some shares may report a different spelling. Only
        // use them when ordinary directory metadata can prove the full route.
        int root = RootLength(path);
        int end = path.IndexOf('\\', root);
        while (true) {
            uint attributes = Attributes(end < 0 ? path : path.Substring(0, end));
            if (attributes == Invalid || (attributes & (Directory | ReparsePoint)) != Directory)
                throw new InvalidOperationException("Payload directory is missing, redirected, or not a directory.");
            if (end < 0) return;
            end = path.IndexOf('\\', end + 1);
        }
    }

    public static ulong FileSize(string file) {
        // A payload copy may overwrite a regular file, never a link to another location.
        using (SafeFileHandle handle = CreateFileW(Extended(file), 0, 7, IntPtr.Zero, 3, 0x00200000, IntPtr.Zero)) {
            FileInformation info;
            if (handle.IsInvalid || !GetFileInformationByHandle(handle, out info)) throw new Win32Exception();
            if ((info.Attributes & (Directory | ReparsePoint)) != 0 || info.Links != 1)
                throw new InvalidOperationException("Payload file is redirected or shared with another path.");
            return ((ulong)info.SizeHigh << 32) | info.SizeLow;
        }
    }

    public static IDictionary<string, ulong> Inventory(string source) {
        string manifest = source + @"\resources\kcoder-release-manifest.json";
        using (SafeFileHandle handle = CreateFileW(Extended(manifest), 0x80000000, 1, IntPtr.Zero, 3, 0x00200000, IntPtr.Zero)) {
            if (handle.IsInvalid) throw new Win32Exception();
            using (var stream = new FileStream(handle, FileAccess.Read))
            using (var reader = new StreamReader(stream, new UTF8Encoding(false, true))) {
                var serializer = new JavaScriptSerializer { MaxJsonLength = Int32.MaxValue };
                var root = serializer.DeserializeObject(reader.ReadToEnd()) as Dictionary<string, object>;
                object kind, platform, version, entries;
                if (root == null || !root.TryGetValue("kind", out kind) || !Equals(kind, "studio-desktop") ||
                    !root.TryGetValue("platform", out platform) || !Equals(platform, "win32") ||
                    !root.TryGetValue("schemaVersion", out version) || !Equals(version, 1) ||
                    !root.TryGetValue("resources", out entries))
                    throw new InvalidOperationException("Extracted payload has an invalid release manifest.");
                var rows = entries as object[];
                if (rows == null || rows.Length == 0) throw new InvalidOperationException("Extracted payload inventory is empty.");
                var inventory = new Dictionary<string, ulong>(StringComparer.OrdinalIgnoreCase);
                foreach (object row in rows) {
                    var member = row as Dictionary<string, object>;
                    object path, size;
                    if (member == null || !member.TryGetValue("path", out path) || !member.TryGetValue("bytes", out size)
                        || !(path is string) || !(size is int || size is long))
                        throw new InvalidOperationException("Extracted payload inventory has an invalid entry.");
                    string relative = (string)path;
                    foreach (string component in relative.Split('/')) {
                        if (component.Length == 0 || component == "." || component == ".." ||
                            component.IndexOfAny(Path.GetInvalidFileNameChars()) >= 0)
                            throw new InvalidOperationException("Extracted payload inventory path is invalid.");
                    }
                    inventory.Add(relative.Replace('/', '\\'), Convert.ToUInt64(size));
                }
                return inventory;
            }
        }
    }

    public static void VerifyInventory(string directory, IDictionary<string, ulong> inventory) {
        foreach (var file in inventory) {
            AttributeData data;
            string path = Extended(directory + @"\resources\" + file.Key);
            if (!GetFileAttributesExW(path, 0, out data) || (data.Attributes & (Directory | ReparsePoint)) != 0 ||
                (((ulong)data.SizeHigh << 32) | data.SizeLow) != file.Value)
                throw new InvalidOperationException("Payload inventory verification failed for " + file.Key + ".");
        }
    }

    static void CheckEntries(string source, string destination, bool destinationExists) {
        FindData entry;
        IntPtr handle = FindFirstFileW(Extended(source + @"\*"), out entry);
        if (handle.ToInt64() == -1) {
            int error = Marshal.GetLastWin32Error();
            // An empty directory is a valid part of the bundle.
            if (error == 2) return;
            throw new Win32Exception(error);
        }
        try {
            do {
                if (entry.Name == "." || entry.Name == "..") continue;
                bool isDirectory = (entry.Attributes & Directory) != 0;
                if ((entry.Attributes & ReparsePoint) != 0) throw new InvalidOperationException("Extracted payload contains a redirected entry.");
                string childSource = source + @"\" + entry.Name, childDestination = destination + @"\" + entry.Name;
                uint target = destinationExists ? Attributes(childDestination) : Invalid;
                if (target != Invalid) {
                    if ((target & ReparsePoint) != 0 || ((target & Directory) != 0) != isDirectory)
                        throw new InvalidOperationException("Destination contains a redirected or incompatible payload entry.");
                    if (!isDirectory) FileSize(childDestination);
                }
                if (isDirectory) CheckEntries(childSource, childDestination, target != Invalid);
            } while (FindNextFileW(handle, out entry));
            int lastError = Marshal.GetLastWin32Error();
            if (lastError != 18) throw new Win32Exception(lastError);
        } finally { FindClose(handle); }
    }

    public static void Prepare(string source, string destination) {
        if (String.Equals(source, destination, StringComparison.OrdinalIgnoreCase) ||
            source.StartsWith(destination + @"\", StringComparison.OrdinalIgnoreCase) ||
            destination.StartsWith(source + @"\", StringComparison.OrdinalIgnoreCase))
            throw new InvalidOperationException("Payload source and destination overlap.");
        CheckDirectoryPath(source);
        CheckDirectoryPath(destination);
        CheckEntries(source, destination, true);
    }
}
"@

try {
    $sourcePath = [KcoderPayloadFiles]::Normalize($Source)
    $destinationPath = [KcoderPayloadFiles]::Normalize($Destination)
    [KcoderPayloadFiles]::Prepare($sourcePath, $destinationPath)
    $required = @('kcoder-studio.exe', 'resources\app.asar', 'resources\bin\kcoder.exe',
        'resources\bin\kcoder-process-supervisor.exe', 'resources\kcoder-release-manifest.json', 'resources\shell\install-cli.ps1')
    $sizes = @{}
    foreach ($leaf in $required) {
        $sizes[$leaf] = [KcoderPayloadFiles]::FileSize("$sourcePath\$leaf")
        if ($sizes[$leaf] -eq 0) { throw "Extracted payload is incomplete for $leaf." }
    }
    $inventory = [KcoderPayloadFiles]::Inventory($sourcePath)
    [KcoderPayloadFiles]::VerifyInventory($sourcePath, $inventory)
    $robocopy = Join-Path ([Environment]::SystemDirectory) 'robocopy.exe'
    # Preserve overwrite behavior even when the old payload has identical size,
    # timestamps, or attributes. Never remove unrelated files from the destination.
    & $robocopy $sourcePath $destinationPath /E /IS /IT /IM /R:0 /W:0 /COPY:DAT /XJ /SL /NFL /NDL /NJH /NJS /NP
    $status = $LASTEXITCODE
    if ($status -lt 0 -or $status -ge 8) { throw "Payload copy failed (robocopy exit $status)." }

    [KcoderPayloadFiles]::VerifyInventory($destinationPath, $inventory)
    foreach ($leaf in $required) {
        if ([KcoderPayloadFiles]::FileSize("$destinationPath\$leaf") -ne $sizes[$leaf]) {
            throw "Installed payload verification failed for $leaf."
        }
    }
    exit 0
} catch {
    Write-Host $_.Exception.Message
    exit 2
}
