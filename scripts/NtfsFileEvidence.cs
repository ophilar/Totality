using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Globalization;
using System.Security.Cryptography;
using System.Text.RegularExpressions;
using Microsoft.Win32.SafeHandles;

// Read-only qualification probe, not a hash-reuse authority. Never enables,
// resets, advances or writes a journal. All handles are scoped to this call.
public static class NtfsFileEvidence {
    [StructLayout(LayoutKind.Sequential)]
    struct FileInfoNative {
        public uint Attributes;
        public System.Runtime.InteropServices.ComTypes.FILETIME Creation, Access, Write;
        public uint Serial, SizeHigh, SizeLow, Links, IndexHigh, IndexLow;
    }

    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, ExactSpelling=true, SetLastError=true)]
    static extern SafeFileHandle CreateFileW(string name, uint access, uint share, IntPtr security, uint disposition, uint flags, IntPtr template);
    [DllImport("kernel32.dll", SetLastError=true)]
    static extern bool GetFileInformationByHandle(SafeFileHandle file, out FileInfoNative info);
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, ExactSpelling=true, SetLastError=true)]
    static extern uint GetFinalPathNameByHandleW(SafeFileHandle file, StringBuilder name, uint length, uint flags);
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, ExactSpelling=true, SetLastError=true)]
    static extern bool GetVolumeInformationByHandleW(SafeFileHandle file, IntPtr name, uint nameLength, out uint serial,
        out uint componentLength, out uint flags, StringBuilder fs, uint fsLength);
    [DllImport("kernel32.dll", SetLastError=true)]
    static extern bool DeviceIoControl(SafeFileHandle file, uint code, byte[] input, uint inputBytes,
        byte[] output, uint outputBytes, out uint returned, IntPtr overlapped);

    static byte[] Read(SafeFileHandle file, uint code, byte[] input, int length, int minimum) {
        byte[] result = new byte[length];
        uint returned;
        if (!DeviceIoControl(file, code, input, (uint)(input == null ? 0 : input.Length),
            result, (uint)result.Length, out returned, IntPtr.Zero) || returned < minimum || returned > result.Length)
            return null;
        Array.Resize(ref result, (int)returned);
        return result;
    }
    static bool IsV2(byte[] data, int start) {
        return data != null && data.Length - start >= 60 && BitConverter.ToUInt16(data, start + 4) == 2 &&
            BitConverter.ToUInt32(data, start) >= 60 && BitConverter.ToUInt32(data, start) <= data.Length - start;
    }
    public sealed class Evidence {
        public string Volume { get; set; }
        public string Serial { get; set; }
        public string FileId { get; set; }
        public string Bytes { get; set; }
        public string JournalId { get; set; }
        public string Usn { get; set; }
        public bool CloseRecord { get; set; }
    }
    static string Dec(ulong n) { return n.ToString(CultureInfo.InvariantCulture); }

    static bool OrdinaryPath(string filePath) {
        return filePath.Length >= 4 && Char.IsLetter(filePath[0]) && filePath[1] == ':' &&
            filePath[2] == '\\' && filePath.IndexOf(':', 2) < 0;
    }
    static SafeFileHandle OpenReadLocked(string filePath) {
        return CreateFileW(filePath, 0x80000000, 1, IntPtr.Zero, 3, 0, IntPtr.Zero);
    }
    public static Evidence Probe(string filePath) {
        if (!OrdinaryPath(filePath)) return null;
        using (SafeFileHandle file = OpenReadLocked(filePath)) {
            return file.IsInvalid ? null : Observe(file);
        }
    }
    static Evidence Observe(SafeFileHandle file) {
            FileInfoNative info;
            if (!GetFileInformationByHandle(file, out info) || (info.Attributes & (0x10 | 0x400)) != 0) return null;
            uint serial, component, flags;
            StringBuilder fs = new StringBuilder(32);
            if (!GetVolumeInformationByHandleW(file, IntPtr.Zero, 0, out serial, out component, out flags, fs, 32) ||
                fs.ToString() != "NTFS" || serial != info.Serial) return null;
            StringBuilder final = new StringBuilder(32768);
            uint count = GetFinalPathNameByHandleW(file, final, (uint)final.Capacity, 1);
            if (count == 0 || count >= final.Capacity) return null;
            string full = final.ToString();
            int delimiter = full.IndexOf("}\\", StringComparison.Ordinal);
            if (!full.StartsWith(@"\\?\Volume{", StringComparison.OrdinalIgnoreCase) || delimiter < 0) return null;
            string volume = full.Substring(0, delimiter + 1);
            Guid volumeGuid;
            if (!Guid.TryParse(volume.Substring(10), out volumeGuid) || full.IndexOf(':', delimiter + 1) >= 0) return null;
            using (SafeFileHandle journal = CreateFileW(volume, 0x80000000, 3, IntPtr.Zero, 3, 0, IntPtr.Zero)) {
                if (journal.IsInvalid) return null;
                byte[] before = Read(journal, 0x000900f4, null, 128, 56); // FSCTL_QUERY_USN_JOURNAL
                byte[] record = Read(file, 0x000900eb, new byte[] {2,0,2,0}, 4096, 60); // FSCTL_READ_FILE_USN_DATA
                if (before == null || !IsV2(record, 0)) return null;
                ulong id = ((ulong)info.IndexHigh << 32) | info.IndexLow;
                if (BitConverter.ToUInt64(record, 8) != id) return null;
                long usn = BitConverter.ToInt64(record, 24);
                ulong journalId = BitConverter.ToUInt64(before, 0);
                if (usn <= 0 || usn < BitConverter.ToInt64(before, 8) ||
                    usn < BitConverter.ToInt64(before, 24) || usn >= BitConverter.ToInt64(before, 16)) return null;
                // READ_USN_JOURNAL_DATA_V0. Request the actual first record at
                // this offset, not the invalid Reason field from READ_FILE.
                byte[] request = new byte[40];
                Buffer.BlockCopy(BitConverter.GetBytes(usn), 0, request, 0, 8);
                Buffer.BlockCopy(BitConverter.GetBytes(UInt32.MaxValue), 0, request, 8, 4);
                Buffer.BlockCopy(BitConverter.GetBytes(journalId), 0, request, 32, 8);
                byte[] actual = Read(journal, 0x000900bb, request, 4096, 68); // FSCTL_READ_USN_JOURNAL
                if (!IsV2(actual, 8) || BitConverter.ToUInt64(actual, 16) != id ||
                    BitConverter.ToInt64(actual, 32) != usn) return null;
                byte[] after = Read(journal, 0x000900f4, null, 128, 56);
                byte[] current = Read(file, 0x000900eb, new byte[] {2,0,2,0}, 4096, 60);
                if (after == null || !IsV2(current, 0) || BitConverter.ToUInt64(after, 0) != journalId ||
                    BitConverter.ToUInt64(current, 8) != id || BitConverter.ToInt64(current, 24) != usn ||
                    usn < BitConverter.ToInt64(after, 8) || usn < BitConverter.ToInt64(after, 24) ||
                    usn >= BitConverter.ToInt64(after, 16)) return null;
                return new Evidence { Volume = volumeGuid.ToString("D"), Serial = Dec(serial), FileId = Dec(id),
                    Bytes = Dec(((ulong)info.SizeHigh << 32) | info.SizeLow), JournalId = Dec(journalId),
                    Usn = Dec((ulong)usn), CloseRecord = (BitConverter.ToUInt32(actual, 48) & 0x80000000) != 0 };
            }
    }

    public sealed class LockedHash {
        public string Method { get; set; }
        public string Sha256 { get; set; }
        public string Bytes { get; set; }
        public Evidence Before { get; set; }
        public Evidence After { get; set; }
        public bool CandidateReceipt { get; set; }
    }
    static bool SameClosedRecord(Evidence a, Evidence b) {
        return a != null && b != null && a.CloseRecord && b.CloseRecord &&
            a.Volume == b.Volume && a.Serial == b.Serial && a.FileId == b.FileId &&
            a.Bytes == b.Bytes && a.JournalId == b.JournalId && a.Usn == b.Usn;
    }
    static string ExactHash(Stream source) {
        using (SHA256 hash = SHA256.Create()) {
            return BitConverter.ToString(hash.ComputeHash(source)).Replace("-", "").ToLowerInvariant();
        }
    }

    // Qualification only: compare this candidate with a separate full read
    // by the canonical JS authority. Hold FILE_SHARE_READ across native
    // evidence and reading; do not open the filename again to hash it.
    public static LockedHash HashLocked(string filePath, Evidence prior, string priorSha256) {
        if (!OrdinaryPath(filePath)) return null;
        using (SafeFileHandle file = OpenReadLocked(filePath)) {
            if (file.IsInvalid) return null;
            FileInfoNative info;
            if (!GetFileInformationByHandle(file, out info) || (info.Attributes & (0x10 | 0x400)) != 0)
                return null;
            string bytes = Dec(((ulong)info.SizeHigh << 32) | info.SizeLow);
            using (FileStream stream = new FileStream(file, FileAccess.Read, 1024 * 1024, false)) {
                Evidence before = Observe(file);
                bool candidate = SameClosedRecord(before, prior) &&
                    before.Bytes == bytes && priorSha256 != null &&
                    Regex.IsMatch(priorSha256, @"\A[a-f0-9]{64}\z");
                string digest = candidate ? priorSha256 : ExactHash(stream);
                Evidence after = Observe(file);
                bool stable = SameClosedRecord(before, after) && before.Bytes == bytes;
                if (candidate && !stable) {
                    stream.Position = 0;
                    digest = ExactHash(stream);
                    candidate = false;
                    before = after;
                    after = Observe(file);
                    stable = SameClosedRecord(before, after) && before.Bytes == bytes;
                }
                if (Dec((ulong)stream.Length) != bytes)
                    throw new IOException("Source length changed under native read lock");
                return new LockedHash { Method = candidate ? "candidate-reuse" : "full-sha256",
                    Sha256 = digest, Bytes = bytes, Before = before, After = after, CandidateReceipt = stable };
            }
        }
    }
}
