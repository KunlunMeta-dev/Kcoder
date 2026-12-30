param(
    [ValidateSet("current", "all")][string]$InstallScope = "current",
    [Parameter(Mandatory = $true)][string]$Source,
    [Parameter(Mandatory = $true)][string]$Destination,
    [Parameter(Mandatory = $true)][string]$Catalog,
    [Parameter(Mandatory = $true)][ValidatePattern('^[0-9a-fA-F]{64}$')][string]$ExpectedSha256
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

# Win32's verbatim path prefix also works in Windows PowerShell's legacy .NET host.
Add-Type -ReferencedAssemblies 'System.Web.Extensions','System.Core' -TypeDefinition @"
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Security.AccessControl;
using System.Security.Principal;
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

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
    static extern bool CreateDirectoryW(string name, IntPtr security);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
    static extern bool MoveFileExW(string from, string to, uint flags);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
    static extern bool DeleteFileW(string name);

    [DllImport("advapi32.dll", SetLastError=true)]
    static extern bool SetKernelObjectSecurity(SafeFileHandle handle, uint information, byte[] descriptor);
    [DllImport("advapi32.dll", SetLastError=true)]
    static extern bool GetKernelObjectSecurity(SafeFileHandle handle, uint information, byte[] descriptor, uint length, out uint needed);

    // Change only the checked installation directory handles. Do not walk
    // unrelated descendants or reset permissions on user data and cache roots.
    static void ProtectDirectory(string path, bool shared, string source) {
        using (var handle = CreateFileW(Extended(path), 0x20080, 3, IntPtr.Zero, 3, 0x02200000, IntPtr.Zero)) {
            FileInformation info;
            if (handle.IsInvalid || !GetFileInformationByHandle(handle, out info)) throw new Win32Exception();
            if ((info.Attributes & (Directory | ReparsePoint)) != Directory)
                throw new InvalidDataException("Invalid installation directory.");
            byte[] bytes = new byte[65536]; uint needed;
            if (!GetKernelObjectSecurity(handle, 5, bytes, (uint)bytes.Length, out needed)) throw new Win32Exception();
            var original = new RawSecurityDescriptor(bytes, 0);
            SecurityIdentifier user;
            using (var identity = WindowsIdentity.GetCurrent()) user = identity.User;
            if (original.Owner == null || (!original.Owner.Equals(user) &&
                !original.Owner.IsWellKnown(WellKnownSidType.LocalSystemSid) &&
                !original.Owner.IsWellKnown(WellKnownSidType.BuiltinAdministratorsSid)))
                throw new InvalidDataException("Choose a dedicated installation directory owned by this account or Administrators.");
            bool unrestricted = original.DiscretionaryAcl == null;
            bool readable = false, hasDeny = false;
            if (!unrestricted) foreach (GenericAce ace in original.DiscretionaryAcl) {
                var grant = ace as QualifiedAce;
                if (grant != null && grant.AceQualifier == AceQualifier.AccessDenied) hasDeny = true;
                if (grant != null && grant.AceQualifier == AceQualifier.AccessAllowed &&
                    grant.SecurityIdentifier.IsWellKnown(WellKnownSidType.BuiltinUsersSid) &&
                    (grant.AccessMask & 0x1200a9) == 0x1200a9 &&
                    (grant.AceFlags & (AceFlags.ObjectInherit | AceFlags.ContainerInherit | AceFlags.InheritOnly | AceFlags.NoPropagateInherit)) ==
                    (AceFlags.ObjectInherit | AceFlags.ContainerInherit)) readable = true;
                if (grant == null || grant.AceQualifier != AceQualifier.AccessAllowed ||
                    grant.SecurityIdentifier.Equals(user) || grant.SecurityIdentifier.IsWellKnown(WellKnownSidType.LocalSystemSid) ||
                    grant.SecurityIdentifier.IsWellKnown(WellKnownSidType.BuiltinAdministratorsSid)) continue;
                if ((grant.AccessMask & 0x500D0156) != 0) unrestricted = true;
            }
            if (!unrestricted && (!shared || readable)) return;
            if (hasDeny) throw new InvalidDataException("Choose a dedicated installation directory without conflicting access rules.");
            // Do not repurpose an unrelated shared folder as an application-only directory.
            FindData entry;
            IntPtr cursor = FindFirstFileW(Extended(path + @"\*"), out entry);
            if (cursor == new IntPtr(-1)) {
                if (Marshal.GetLastWin32Error() != 2) throw new Win32Exception();
            } else try {
                do {
                    if (entry.Name == "." || entry.Name == "..") continue;
                    if (Attributes(source + @"\" + entry.Name) == Invalid)
                        throw new InvalidDataException("Select a dedicated installation directory, not an existing shared folder.");
                } while (FindNextFileW(cursor, out entry));
                if (Marshal.GetLastWin32Error() != 18) throw new Win32Exception();
            } finally { FindClose(cursor); }
            string access = "D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)" +
                (shared ? "(A;OICI;0x1200a9;;;BU)" : "(A;OICI;FA;;;" + user.Value + ")");
            var descriptor = new RawSecurityDescriptor(access);
            bytes = new byte[descriptor.BinaryLength];
            descriptor.GetBinaryForm(bytes, 0);
            using (var update = CreateFileW(Extended(path), 0x40080, 3, IntPtr.Zero, 3, 0x02200000, IntPtr.Zero)) {
                FileInformation target;
                if (update.IsInvalid || !GetFileInformationByHandle(update, out target) ||
                    target.VolumeSerial != info.VolumeSerial || target.FileIndexHigh != info.FileIndexHigh ||
                    target.FileIndexLow != info.FileIndexLow || (target.Attributes & (Directory | ReparsePoint)) != Directory)
                    throw new InvalidDataException("Cannot confirm installation directory for access update.");
                if (!SetKernelObjectSecurity(update, 4, bytes)) throw new Win32Exception();
            }
        }
    }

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

    public class Member {
        public ulong Size;
        public string Hash;
    }

    static string Hex(byte[] digest) {
        return BitConverter.ToString(digest).Replace("-", "").ToLowerInvariant();
    }

    static FileStream OpenInput(string path) {
        SafeFileHandle handle = CreateFileW(Extended(path), 0x80000000, 1, IntPtr.Zero, 3, 0x00200000, IntPtr.Zero);
        try {
            FileInformation info;
            if (handle.IsInvalid || !GetFileInformationByHandle(handle, out info)) throw new Win32Exception();
            if ((info.Attributes & (Directory | ReparsePoint)) != 0 || info.Links != 1)
                throw new InvalidOperationException("Payload file is redirected or shared with another path.");
            return new FileStream(handle, FileAccess.Read);
        } catch { handle.Dispose(); throw; }
    }

    public static IDictionary<string, Member> Inventory(string catalog, string expectedHash) {
        // Read the index once. The accepted digest is a constant compiled into
        // the installer, independent of the extracted application directory.
        byte[] bytes;
        using (var file = OpenInput(Normalize(catalog))) {
            if (file.Length <= 0 || file.Length > 67108864) throw new InvalidDataException("Invalid payload index size.");
            using (var reader = new BinaryReader(file)) bytes = reader.ReadBytes((int)file.Length);
        }
        using (var sha = SHA256.Create()) {
            if (!String.Equals(Hex(sha.ComputeHash(bytes)), expectedHash, StringComparison.OrdinalIgnoreCase))
                throw new InvalidDataException("The installer payload index did not match its digest.");
        }
        var serializer = new JavaScriptSerializer { MaxJsonLength = 67108864 };
        var root = serializer.DeserializeObject(new UTF8Encoding(false, true).GetString(bytes)) as Dictionary<string, object>;
        if (root == null || !Equals(root["kind"], "studio-desktop") || !Equals(root["platform"], "win32") || !Equals(root["schemaVersion"], 1))
            throw new InvalidDataException("Invalid installer payload index.");
        var inventory = new Dictionary<string, Member>(StringComparer.OrdinalIgnoreCase);
        foreach (object row in (object[])root["resources"]) {
            var member = (Dictionary<string, object>)row;
            var relative = (string)member["path"];
            var hash = (string)member["sha256"];
            if (hash == null || hash.Length != 64) throw new InvalidDataException("Invalid file digest.");
            foreach (string component in relative.Split('/')) {
                if (component.Length == 0 || component.EndsWith(".") || component.EndsWith(" ") ||
                    component.IndexOfAny(Path.GetInvalidFileNameChars()) >= 0)
                    throw new InvalidDataException("Invalid payload path.");
            }
            inventory.Add(relative.Replace('/', '\\'), new Member { Size = Convert.ToUInt64(member["bytes"]), Hash = hash });
        }
        return inventory;
    }

    public static void VerifyInventory(string directory, IDictionary<string, Member> inventory, bool verifyContent) {
        foreach (var file in inventory) {
            AttributeData data;
            string path = Extended(directory + @"\" + file.Key);
            if (!GetFileAttributesExW(path, 0, out data) || (data.Attributes & (Directory | ReparsePoint)) != 0 ||
                (((ulong)data.SizeHigh << 32) | data.SizeLow) != file.Value.Size)
                throw new InvalidOperationException("Payload inventory verification failed for " + file.Key + ".");
            if (verifyContent) {
                // Check the final names after publication, including the signed
                // Electron executable and the embedded resource manifest.
                using (var installed = OpenInput(directory + @"\" + file.Key))
                using (var hash = SHA256.Create()) {
                    if (Hex(hash.ComputeHash(installed)) != file.Value.Hash)
                        throw new InvalidDataException("Installed payload digest mismatch for " + file.Key + ".");
                }
            }
        }
    }

    static void EnsureDirectory(string path) {
        if (Attributes(path) == Invalid) {
            EnsureDirectory(path.Substring(0, path.LastIndexOf('\\')));
            if (!CreateDirectoryW(Extended(path), IntPtr.Zero) && Marshal.GetLastWin32Error() != 183)
                throw new Win32Exception();
        }
        CheckDirectoryPath(path);
    }

    public static void Publish(string source, string destination, IDictionary<string, Member> inventory, bool shared) {
        var protectedPaths = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        ProtectDirectory(destination, shared, source);
        protectedPaths.Add(destination);
        // Only indexed files are eligible. Hash the bytes on the way into
        // exclusive staging files, then replace the old files after all match.
        var pending = new List<KeyValuePair<string, string>>();
        int moved = 0;
        try {
            foreach (var pair in inventory) {
                string from = source + @"\" + pair.Key;
                string to = destination + @"\" + pair.Key;
                string directory = to.Substring(0, to.LastIndexOf('\\'));
                EnsureDirectory(directory);
                for (string part = directory; protectedPaths.Add(part); part = part.Substring(0, part.LastIndexOf('\\')))
                    ProtectDirectory(part, shared, source + part.Substring(destination.Length));
                string temporary = Extended(directory + @"\.kc-" + Guid.NewGuid().ToString("N") + ".tmp");
                using (var input = OpenInput(from))
                using (var handle = CreateFileW(temporary, 0x40000000, 0, IntPtr.Zero, 1, 0x00200000, IntPtr.Zero)) {
                    if (handle.IsInvalid) throw new Win32Exception();
                    pending.Add(new KeyValuePair<string, string>(temporary, to));
                    using (var output = new FileStream(handle, FileAccess.Write))
                    using (var hash = SHA256.Create())
                    using (var writer = new CryptoStream(output, hash, CryptoStreamMode.Write)) {
                        input.CopyTo(writer);
                        writer.FlushFinalBlock();
                        if ((ulong)input.Position != pair.Value.Size || Hex(hash.Hash) != pair.Value.Hash)
                            throw new InvalidDataException("Payload digest verification failed for " + pair.Key + ".");
                    }
                }
            }
            foreach (var file in pending) {
                CheckDirectoryPath(file.Value.Substring(0, file.Value.LastIndexOf('\\')));
                if (Attributes(file.Value) != Invalid) FileSize(file.Value);
                if (!MoveFileExW(file.Key, Extended(file.Value), 1)) throw new Win32Exception();
                moved++;
            }
        } finally {
            for (int i = moved; i < pending.Count; i++) DeleteFileW(pending[i].Key);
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
    $inventory = [KcoderPayloadFiles]::Inventory($Catalog, $ExpectedSha256)
    $sizes = @{}
    foreach ($leaf in $required) {
        if (!$inventory.ContainsKey($leaf)) { throw "Payload catalog is missing $leaf." }
        $sizes[$leaf] = [KcoderPayloadFiles]::FileSize("$sourcePath\$leaf")
        if ($sizes[$leaf] -eq 0) { throw "Extracted payload is incomplete for $leaf." }
    }
    [KcoderPayloadFiles]::VerifyInventory($sourcePath, $inventory, $false)
    [KcoderPayloadFiles]::Publish($sourcePath, $destinationPath, $inventory, ($InstallScope -eq "all"))
    [KcoderPayloadFiles]::VerifyInventory($destinationPath, $inventory, $true)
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
