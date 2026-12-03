using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Threading;
using System.Web.Script.Serialization;

internal static class OrbitVoiceCapture
{
    private const int SharedMode = 0;
    private const uint EventCallback = 0x00040000;
    private const uint SilentBuffer = 0x00000002;
    private const int PcmFormat = 1;
    private const int ExtensibleFormat = 0xfffe;
    private const int FloatFormat = 3;
    private const int CaptureBufferDuration = 10000000;
    private const int OutputRate = 16000;
    private const int OutputSamplesPerFrame = 800;
    private const int MaxQueuedSamples = 120000;

    private static readonly Guid AudioClientId =
        new Guid("1CB9AD4C-DBFA-4c32-B178-C2F568A703B2");
    private static readonly Guid AudioCaptureClientId =
        new Guid("C8ADBD64-E71E-48a0-A4DE-185C395CD317");
    private static readonly Guid PcmSubFormat =
        new Guid("00000001-0000-0010-8000-00aa00389b71");
    private static readonly Guid FloatSubFormat =
        new Guid("00000003-0000-0010-8000-00aa00389b71");
    private static readonly Guid AudioSessionId =
        new Guid("CCF1A2E1-43DD-4EE9-8B27-6C3D54F8A010");
    private static readonly Guid DevicePropertySet =
        new Guid("A45C254E-DF1C-4EFD-8020-67D146A850E0");

    private static int Main(string[] args)
    {
        try
        {
            LowerIntegrityLevel();
            if (args.Length == 1 && args[0] == "--list-devices")
            {
                ListDevices();
                return 0;
            }
            if (args.Length == 0)
            {
                CaptureDefaultMicrophone(null);
                return 0;
            }
            if (args.Length == 2 && args[0] == "--device-id" &&
                args[1].Length > 0 && args[1].Length <= 2048 &&
                args[1].IndexOf('\0') < 0)
            {
                CaptureDefaultMicrophone(args[1]);
                return 0;
            }
            else
                throw new InvalidOperationException("Unexpected arguments.");
        }
        catch (Exception error)
        {
            Console.Error.WriteLine(error.GetType().Name + ": " + error.Message);
            return 2;
        }
    }

    private static void ListDevices()
    {
        CheckHResult(CoInitializeEx(IntPtr.Zero, 0), "COM initialization");
        IMMDeviceEnumerator enumerator = null;
        IMMDeviceCollection devices = null;
        List<Dictionary<string, string>> result = new List<Dictionary<string, string>>();
        try
        {
            enumerator = (IMMDeviceEnumerator)new MMDeviceEnumerator();
            CheckHResult(
                enumerator.EnumAudioEndpoints(DataFlow.Capture, 1, out devices),
                "Microphone enumeration");
            uint count;
            CheckHResult(devices.GetCount(out count), "Microphone count query");
            if (count > 64)
                throw new InvalidOperationException("Too many microphone devices were enumerated.");
            for (uint index = 0; index < count; index++)
            {
                IMMDevice device = null;
                try
                {
                    CheckHResult(devices.Item(index, out device), "Microphone lookup");
                    IntPtr idPointer;
                    CheckHResult(device.GetId(out idPointer), "Microphone identifier query");
                    string id;
                    try
                    {
                        id = Marshal.PtrToStringUni(idPointer);
                    }
                    finally
                    {
                        Marshal.FreeCoTaskMem(idPointer);
                    }
                    if (String.IsNullOrEmpty(id) || id.Length > 2048)
                        throw new InvalidOperationException("Microphone identifier is invalid.");
                    result.Add(new Dictionary<string, string>
                    {
                        { "id", id },
                        { "name", GetDeviceName(device) }
                    });
                }
                finally
                {
                    if (device != null && Marshal.IsComObject(device))
                        Marshal.ReleaseComObject(device);
                }
            }
            Console.Out.WriteLine(new JavaScriptSerializer().Serialize(result));
        }
        finally
        {
            if (devices != null && Marshal.IsComObject(devices))
                Marshal.ReleaseComObject(devices);
            if (enumerator != null && Marshal.IsComObject(enumerator))
                Marshal.ReleaseComObject(enumerator);
            CoUninitialize();
        }
    }

    private static string GetDeviceName(IMMDevice device)
    {
        IPropertyStore properties = null;
        try
        {
            CheckHResult(device.OpenPropertyStore(0, out properties), "Microphone properties");
            PropertyKey key = new PropertyKey();
            key.FormatId = DevicePropertySet;
            key.PropertyId = 14;
            PropVariant value;
            CheckHResult(properties.GetValue(ref key, out value), "Microphone name query");
            try
            {
                string name = (value.VariantType != 31 && value.VariantType != 8) ||
                    value.PointerValue == IntPtr.Zero
                    ? String.Empty
                    : Marshal.PtrToStringUni(value.PointerValue);
                if (String.IsNullOrWhiteSpace(name))
                    return "Microphone";
                return name.Length <= 256 ? name : name.Substring(0, 256);
            }
            finally
            {
                PropVariantClear(ref value);
            }
        }
        finally
        {
            if (properties != null && Marshal.IsComObject(properties))
                Marshal.ReleaseComObject(properties);
        }
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct PropertyKey
    {
        public Guid FormatId;
        public uint PropertyId;
    }

    [StructLayout(LayoutKind.Explicit, Size = 24)]
    private struct PropVariant
    {
        [FieldOffset(0)] public ushort VariantType;
        [FieldOffset(8)] public IntPtr PointerValue;
    }

    private static void CaptureDefaultMicrophone(string deviceId)
    {
        CheckHResult(CoInitializeEx(IntPtr.Zero, 0), "COM initialization");
        EventWaitHandle audioEvent = null;
        IntPtr formatPointer = IntPtr.Zero;
        IMMDeviceEnumerator enumerator = null;
        IMMDevice device = null;
        IAudioClient audioClient = null;
        IAudioCaptureClient captureClient = null;
        bool started = false;
        try
        {
            enumerator = (IMMDeviceEnumerator)new MMDeviceEnumerator();
            if (deviceId == null)
            {
                CheckHResult(
                    enumerator.GetDefaultAudioEndpoint(DataFlow.Capture, Role.Communications, out device),
                    "Default microphone selection");
            }
            else
            {
                CheckHResult(enumerator.GetDevice(deviceId, out device), "Microphone selection");
            }

            object audioClientObject;
            Guid audioClientId = AudioClientId;
            CheckHResult(
                device.Activate(ref audioClientId, 23, IntPtr.Zero, out audioClientObject),
                "Audio client activation");
            audioClient = (IAudioClient)audioClientObject;
            CheckHResult(audioClient.GetMixFormat(out formatPointer), "Microphone format query");
            WaveFormat format = (WaveFormat)Marshal.PtrToStructure(formatPointer, typeof(WaveFormat));
            AudioSampleFormat sampleFormat = ReadSampleFormat(formatPointer, format);
            if (format.Channels < 1 || format.Channels > 8 ||
                format.BlockAlign < format.Channels * sampleFormat.BytesPerSample ||
                format.SamplesPerSecond < OutputRate ||
                format.SamplesPerSecond % 20 != 0)
            {
                throw new InvalidOperationException("The selected microphone format is unsupported.");
            }

            Guid audioSessionId = AudioSessionId;
            CheckHResult(
                audioClient.Initialize(
                    SharedMode,
                    EventCallback,
                    CaptureBufferDuration,
                    0,
                    formatPointer,
                    ref audioSessionId),
                "Microphone stream initialization");

            audioEvent = new EventWaitHandle(false, EventResetMode.AutoReset);
            CheckHResult(audioClient.SetEventHandle(audioEvent.SafeWaitHandle.DangerousGetHandle()),
                "Microphone event setup");

            object captureClientObject;
            Guid captureClientId = AudioCaptureClientId;
            CheckHResult(
                audioClient.GetService(ref captureClientId, out captureClientObject),
                "Microphone capture service");
            captureClient = (IAudioCaptureClient)captureClientObject;

            CheckHResult(audioClient.Start(), "Microphone capture start");
            started = true;
            CaptureLoop(audioEvent, audioClient, captureClient, format, sampleFormat);
        }
        finally
        {
            if (started && audioClient != null)
                audioClient.Stop();
            if (formatPointer != IntPtr.Zero)
                Marshal.FreeCoTaskMem(formatPointer);
            if (audioEvent != null)
                audioEvent.Dispose();
            if (captureClient != null && Marshal.IsComObject(captureClient))
                Marshal.ReleaseComObject(captureClient);
            if (audioClient != null && Marshal.IsComObject(audioClient))
                Marshal.ReleaseComObject(audioClient);
            if (device != null && Marshal.IsComObject(device))
                Marshal.ReleaseComObject(device);
            if (enumerator != null && Marshal.IsComObject(enumerator))
                Marshal.ReleaseComObject(enumerator);
            CoUninitialize();
        }
    }

    private static void CaptureLoop(
        EventWaitHandle audioEvent,
        IAudioClient audioClient,
        IAudioCaptureClient captureClient,
        WaveFormat format,
        AudioSampleFormat sampleFormat)
    {
        Queue<float> samples = new Queue<float>();
        System.IO.Stream writer = Console.OpenStandardOutput();
        uint sequence = 0;
        int sourceFramesPerOutputFrame = format.SamplesPerSecond / 20;
        while (true)
        {
            if (!audioEvent.WaitOne(1000))
                continue;

            uint padding;
            CheckHResult(audioClient.GetCurrentPadding(out padding), "Microphone padding query");
            uint bufferFrames;
            CheckHResult(audioClient.GetBufferSize(out bufferFrames), "Microphone buffer query");
            if (padding > bufferFrames)
                throw new InvalidOperationException("Microphone buffer state is invalid.");
            uint availableFrames = padding;
            while (availableFrames > 0)
            {
                IntPtr data;
                uint frames;
                uint flags;
                ulong devicePosition;
                ulong qpcPosition;
                CheckHResult(
                    captureClient.GetBuffer(
                        out data, out frames, out flags, out devicePosition, out qpcPosition),
                    "Microphone buffer read");
                if (frames == 0 || frames > bufferFrames || frames > availableFrames)
                    throw new InvalidOperationException("Microphone returned an invalid buffer.");
                int byteCount = checked((int)frames * format.BlockAlign);
                if (byteCount > 1024 * 1024)
                    throw new InvalidOperationException("Microphone buffer exceeded its limit.");

                if ((flags & SilentBuffer) != 0)
                {
                    for (int index = 0; index < frames; index++)
                        samples.Enqueue(0);
                }
                else
                {
                    byte[] bytes = new byte[byteCount];
                    Marshal.Copy(data, bytes, 0, byteCount);
                    for (int frame = 0; frame < frames; frame++)
                    {
                        float mono = 0;
                        for (int channel = 0; channel < format.Channels; channel++)
                        {
                            int offset = frame * format.BlockAlign +
                                channel * sampleFormat.BytesPerSample;
                            float sample = ReadSample(bytes, offset, sampleFormat);
                            mono += (float.IsNaN(sample) || float.IsInfinity(sample)) ? 0 : sample;
                        }
                        samples.Enqueue(Math.Max(-1.0f, Math.Min(1.0f, mono / format.Channels)));
                    }
                }

                if (samples.Count > MaxQueuedSamples)
                    throw new InvalidOperationException("Microphone sample queue exceeded its limit.");
                CheckHResult(captureClient.ReleaseBuffer(frames), "Microphone buffer release");
                availableFrames -= frames;

                while (samples.Count >= sourceFramesPerOutputFrame)
                {
                    float[] input = new float[sourceFramesPerOutputFrame];
                    for (int index = 0; index < input.Length; index++)
                        input[index] = samples.Dequeue();
                    WriteFrame(writer, input, format.SamplesPerSecond, sequence++);
                }
            }
        }
    }

    private static void WriteFrame(
        System.IO.Stream writer,
        float[] input,
        int sampleRate,
        uint sequence)
    {
        byte[] frame = new byte[16 + OutputSamplesPerFrame * 2];
        frame[0] = (byte)'M';
        frame[1] = (byte)'Y';
        frame[2] = (byte)'A';
        frame[3] = (byte)'1';
        frame[4] = 1;
        frame[5] = 1;
        WriteUInt32(frame, 8, sequence);
        WriteUInt32(frame, 12, (uint)(OutputSamplesPerFrame * 2));

        for (int index = 0; index < OutputSamplesPerFrame; index++)
        {
            double sourcePosition = index * sampleRate / (double)OutputRate;
            int first = Math.Min((int)sourcePosition, input.Length - 1);
            int second = Math.Min(first + 1, input.Length - 1);
            float fraction = (float)(sourcePosition - first);
            float sample = input[first] + (input[second] - input[first]) * fraction;
            short pcm = (short)Math.Round(Math.Max(-1.0f, Math.Min(1.0f, sample)) * 32767);
            int offset = 16 + index * 2;
            frame[offset] = (byte)(pcm & 0xff);
            frame[offset + 1] = (byte)((pcm >> 8) & 0xff);
        }

        writer.Write(frame, 0, frame.Length);
        writer.Flush();
    }

    private static void WriteUInt32(byte[] buffer, int offset, uint value)
    {
        buffer[offset] = (byte)(value & 0xff);
        buffer[offset + 1] = (byte)((value >> 8) & 0xff);
        buffer[offset + 2] = (byte)((value >> 16) & 0xff);
        buffer[offset + 3] = (byte)((value >> 24) & 0xff);
    }

    private static AudioSampleFormat ReadSampleFormat(IntPtr formatPointer, WaveFormat format)
    {
        Guid subFormat = format.FormatTag == ExtensibleFormat
            ? (Guid)Marshal.PtrToStructure(
                IntPtr.Add(formatPointer, 24), typeof(Guid))
            : (format.FormatTag == FloatFormat ? FloatSubFormat : PcmSubFormat);
        if (subFormat == FloatSubFormat && format.BitsPerSample == 32)
            return new AudioSampleFormat(4, true);
        if (subFormat == PcmSubFormat &&
            (format.BitsPerSample == 16 || format.BitsPerSample == 24 ||
             format.BitsPerSample == 32))
            return new AudioSampleFormat(format.BitsPerSample / 8, false);
        throw new InvalidOperationException("The selected microphone sample format is unsupported.");
    }

    private static float ReadSample(byte[] bytes, int offset, AudioSampleFormat format)
    {
        if (format.IsFloat)
            return BitConverter.ToSingle(bytes, offset);
        if (format.BytesPerSample == 2)
            return BitConverter.ToInt16(bytes, offset) / 32768.0f;
        if (format.BytesPerSample == 3)
        {
            int value = bytes[offset] | (bytes[offset + 1] << 8) | (bytes[offset + 2] << 16);
            if ((value & 0x800000) != 0)
                value |= unchecked((int)0xff000000);
            return value / 8388608.0f;
        }
        return BitConverter.ToInt32(bytes, offset) / 2147483648.0f;
    }

    private static void LowerIntegrityLevel()
    {
        IntPtr token = IntPtr.Zero;
        IntPtr sid = IntPtr.Zero;
        IntPtr labelPointer = IntPtr.Zero;
        try
        {
            if (!OpenProcessToken(
                    GetCurrentProcess(), TokenAdjustDefault | TokenQuery, out token))
                throw new InvalidOperationException("Could not open the helper process token.");
            if (!ConvertStringSidToSid("S-1-16-4096", out sid))
                throw new InvalidOperationException("Could not create the low-integrity SID.");
            TokenMandatoryLabel label = new TokenMandatoryLabel();
            label.Sid = sid;
            label.Attributes = GroupIntegrity;
            int labelSize = checked(
                Marshal.SizeOf(typeof(TokenMandatoryLabel)) + (int)GetLengthSid(sid));
            labelPointer = Marshal.AllocHGlobal(labelSize);
            Marshal.StructureToPtr(label, labelPointer, false);
            if (!SetTokenInformation(token, TokenIntegrityLevel, labelPointer, labelSize))
                throw new InvalidOperationException("Could not lower the helper integrity level.");
        }
        finally
        {
            if (labelPointer != IntPtr.Zero)
                Marshal.FreeHGlobal(labelPointer);
            if (sid != IntPtr.Zero)
                LocalFree(sid);
            if (token != IntPtr.Zero)
                CloseHandle(token);
        }
    }

    private static void CheckHResult(int result, string operation)
    {
        if (result < 0)
            throw new COMException(operation + " failed.", result);
    }

    private struct AudioSampleFormat
    {
        public readonly int BytesPerSample;
        public readonly bool IsFloat;

        public AudioSampleFormat(int bytesPerSample, bool isFloat)
        {
            BytesPerSample = bytesPerSample;
            IsFloat = isFloat;
        }
    }

    [StructLayout(LayoutKind.Sequential, Pack = 2)]
    private struct WaveFormat
    {
        public ushort FormatTag;
        public ushort Channels;
        public int SamplesPerSecond;
        public int AverageBytesPerSecond;
        public ushort BlockAlign;
        public ushort BitsPerSample;
        public ushort ExtraSize;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct TokenMandatoryLabel
    {
        public IntPtr Sid;
        public int Attributes;
    }

    private enum DataFlow
    {
        Render = 0,
        Capture = 1,
        All = 2
    }

    private enum Role
    {
        Console = 0,
        Multimedia = 1,
        Communications = 2
    }

    [ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")]
    private class MMDeviceEnumerator { }

    [ComImport, InterfaceType(ComInterfaceType.InterfaceIsIUnknown),
     Guid("A95664D2-9614-4F35-A746-DE8DB63617E6")]
    private interface IMMDeviceEnumerator
    {
        [PreserveSig] int EnumAudioEndpoints(
            DataFlow dataFlow, uint stateMask, out IMMDeviceCollection devices);
        [PreserveSig] int GetDefaultAudioEndpoint(DataFlow dataFlow, Role role, out IMMDevice device);
        [PreserveSig] int GetDevice([MarshalAs(UnmanagedType.LPWStr)] string id, out IMMDevice device);
        [PreserveSig] int RegisterEndpointNotificationCallback(IntPtr callback);
        [PreserveSig] int UnregisterEndpointNotificationCallback(IntPtr callback);
    }

    [ComImport, InterfaceType(ComInterfaceType.InterfaceIsIUnknown),
     Guid("D666063F-1587-4E43-81F1-B948E807363F")]
    private interface IMMDevice
    {
        [PreserveSig] int Activate(ref Guid iid, int classContext, IntPtr activationParameters,
            [MarshalAs(UnmanagedType.IUnknown)] out object interfacePointer);
        [PreserveSig] int OpenPropertyStore(int access, out IPropertyStore properties);
        [PreserveSig] int GetId(out IntPtr id);
        [PreserveSig] int GetState(out uint state);
    }

    [ComImport, InterfaceType(ComInterfaceType.InterfaceIsIUnknown),
     Guid("0BD7A1BE-7A1A-44DB-8397-CC5392387B5E")]
    private interface IMMDeviceCollection
    {
        [PreserveSig] int GetCount(out uint count);
        [PreserveSig] int Item(uint index, out IMMDevice device);
    }

    [ComImport, InterfaceType(ComInterfaceType.InterfaceIsIUnknown),
     Guid("886D8EEB-8CF2-4446-8D02-CDBA1DBDCF99")]
    private interface IPropertyStore
    {
        [PreserveSig] int GetCount(out uint count);
        [PreserveSig] int GetAt(uint index, out PropertyKey key);
        [PreserveSig] int GetValue(ref PropertyKey key, out PropVariant value);
        [PreserveSig] int SetValue(ref PropertyKey key, ref PropVariant value);
        [PreserveSig] int Commit();
    }

    [ComImport, InterfaceType(ComInterfaceType.InterfaceIsIUnknown),
     Guid("1CB9AD4C-DBFA-4c32-B178-C2F568A703B2")]
    private interface IAudioClient
    {
        [PreserveSig] int Initialize(int shareMode, uint streamFlags, long bufferDuration,
            long periodicity, IntPtr format, ref Guid audioSessionGuid);
        [PreserveSig] int GetBufferSize(out uint bufferSize);
        [PreserveSig] int GetStreamLatency(out long latency);
        [PreserveSig] int GetCurrentPadding(out uint padding);
        [PreserveSig] int IsFormatSupported(int shareMode, IntPtr format, out IntPtr closestMatch);
        [PreserveSig] int GetMixFormat(out IntPtr format);
        [PreserveSig] int GetDevicePeriod(out long defaultPeriod, out long minimumPeriod);
        [PreserveSig] int Start();
        [PreserveSig] int Stop();
        [PreserveSig] int Reset();
        [PreserveSig] int SetEventHandle(IntPtr eventHandle);
        [PreserveSig] int GetService(ref Guid serviceId,
            [MarshalAs(UnmanagedType.IUnknown)] out object service);
    }

    [ComImport, InterfaceType(ComInterfaceType.InterfaceIsIUnknown),
     Guid("C8ADBD64-E71E-48a0-A4DE-185C395CD317")]
    private interface IAudioCaptureClient
    {
        [PreserveSig] int GetBuffer(out IntPtr data, out uint frames, out uint flags,
            out ulong devicePosition, out ulong qpcPosition);
        [PreserveSig] int ReleaseBuffer(uint frames);
        [PreserveSig] int GetNextPacketSize(out uint frames);
    }

    private const uint TokenQuery = 0x0008;
    private const uint TokenAdjustDefault = 0x0080;
    private const int TokenIntegrityLevel = 25;
    private const int GroupIntegrity = 0x00000020;

    [DllImport("kernel32.dll")]
    private static extern IntPtr GetCurrentProcess();

    [DllImport("advapi32.dll", SetLastError = true)]
    private static extern bool OpenProcessToken(IntPtr processHandle, uint desiredAccess,
        out IntPtr tokenHandle);

    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool ConvertStringSidToSid(string stringSid, out IntPtr sid);

    [DllImport("advapi32.dll", SetLastError = true)]
    private static extern uint GetLengthSid(IntPtr sid);

    [DllImport("advapi32.dll", SetLastError = true)]
    private static extern bool SetTokenInformation(IntPtr tokenHandle, int tokenInformationClass,
        IntPtr tokenInformation, int tokenInformationLength);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool CloseHandle(IntPtr handle);

    [DllImport("kernel32.dll")]
    private static extern IntPtr LocalFree(IntPtr memory);

    [DllImport("ole32.dll")]
    private static extern int CoInitializeEx(IntPtr reserved, uint coInit);

    [DllImport("ole32.dll")]
    private static extern void CoUninitialize();

    [DllImport("ole32.dll")]
    private static extern int PropVariantClear(ref PropVariant variant);
}
