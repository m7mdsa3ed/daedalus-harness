# Compile GPUI's Direct3D shaders with the compiler every Windows has in System32, so building
# needs no Visual Studio and no SDK. Same entry points, profiles and optimization as GPUI's build.rs.
param([Parameter(Mandatory)][string]$Source, [Parameter(Mandatory)][string]$Out)
$ErrorActionPreference = "Stop"

Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class Hlsl {
    [ComImport, Guid("8BA5FB08-5195-40e2-AC58-0D989C3A0102"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IBlob { [PreserveSig] IntPtr Data(); [PreserveSig] UIntPtr Size(); }
    [DllImport("d3dcompiler_47.dll", CharSet = CharSet.Ansi)]
    static extern int D3DCompile(byte[] src, UIntPtr size, string name, IntPtr defines, IntPtr include, string entry, string target, uint flags, uint effect, out IBlob code, out IBlob errors);
    static byte[] Read(IBlob b) { var a = new byte[(int)b.Size()]; Marshal.Copy(b.Data(), a, 0, a.Length); return a; }
    public static byte[] Compile(byte[] src, string entry, string target) {
        IBlob code, errors;
        const uint OPTIMIZATION_LEVEL3 = 1u << 15;
        int hr = D3DCompile(src, (UIntPtr)src.Length, "shaders.hlsl", IntPtr.Zero, IntPtr.Zero, entry, target, OPTIMIZATION_LEVEL3, 0, out code, out errors);
        if (hr < 0) throw new Exception(entry + ": " + (errors == null ? "0x" + hr.ToString("x") : Encoding.ASCII.GetString(Read(errors))));
        return Read(code);
    }
}
"@

$text = [IO.File]::ReadAllBytes($Source)
foreach ($module in "quad", "opaque_quad", "shadow", "path_tile", "underline", "monochrome_sprite", "subpixel_sprite", "polychrome_sprite", "backdrop") {
    foreach ($stage in @(@("vertex", "vs"), @("fragment", "ps"))) {
        $code = [Hlsl]::Compile($text, "${module}_$($stage[0])", "$($stage[1])_4_1")
        [IO.File]::WriteAllBytes("$Out\${module}_$($stage[1]).cso", $code)
    }
}
