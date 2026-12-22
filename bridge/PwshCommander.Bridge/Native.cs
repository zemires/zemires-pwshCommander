// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

using System.Runtime.InteropServices;

namespace PwshCommander.Bridge;

/// <summary>
/// Injects the wake chord (Ctrl+Alt+Shift+F24) into this process's console input buffer.
/// PSReadLine reads it like a real key press and runs our key handler on the pipeline thread.
/// That is the only safe way to run code in the main runspace while PSReadLine waits for input.
/// </summary>
internal static class Native
{
    private const uint GenericRead = 0x80000000, GenericWrite = 0x40000000;
    private const uint FileShareRead = 1, FileShareWrite = 2, OpenExisting = 3;
    private const ushort KeyEvent = 0x0001;
    private const ushort VkF24 = 0x87;
    private const uint RightAlt = 0x0001, LeftAlt = 0x0002, LeftCtrl = 0x0008, Shift = 0x0010;

    [StructLayout(LayoutKind.Explicit, CharSet = CharSet.Unicode)]
    private struct InputRecord
    {
        [FieldOffset(0)] public ushort EventType;
        [FieldOffset(4)] public int KeyDown;
        [FieldOffset(8)] public ushort RepeatCount;
        [FieldOffset(10)] public ushort VirtualKeyCode;
        [FieldOffset(12)] public ushort VirtualScanCode;
        [FieldOffset(14)] public char UnicodeChar;
        [FieldOffset(16)] public uint ControlKeyState;
    }

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern IntPtr CreateFileW(string name, uint access, uint share, IntPtr sec, uint disposition, uint flags, IntPtr template);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool WriteConsoleInputW(IntPtr handle, InputRecord[] records, uint length, out uint written);

    private static IntPtr _conin = IntPtr.Zero;

    public static bool InjectWakeKey()
    {
        if (!OperatingSystem.IsWindows()) return false;
        if (_conin == IntPtr.Zero || _conin == new IntPtr(-1))
            _conin = CreateFileW("CONIN$", GenericRead | GenericWrite, FileShareRead | FileShareWrite, IntPtr.Zero, OpenExisting, 0, IntPtr.Zero);
        if (_conin == new IntPtr(-1)) return false;

        var state = LeftAlt | LeftCtrl | Shift;
        var records = new[]
        {
            new InputRecord { EventType = KeyEvent, KeyDown = 1, RepeatCount = 1, VirtualKeyCode = VkF24, ControlKeyState = state },
            new InputRecord { EventType = KeyEvent, KeyDown = 0, RepeatCount = 1, VirtualKeyCode = VkF24, ControlKeyState = state },
        };
        _ = RightAlt;
        return WriteConsoleInputW(_conin, records, (uint)records.Length, out _);
    }
}
