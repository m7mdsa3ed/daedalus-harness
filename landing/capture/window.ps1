# Saves one window as a PNG by its process id, without what is behind it. Used by shoot.sh.
param([int]$ProcId,[string]$Out,[int]$PxW=1440,[int]$PxH=900)
Add-Type -AssemblyName System.Drawing
Add-Type @"
using System; using System.Text; using System.Runtime.InteropServices;
public class U {
 public delegate bool P(IntPtr h, IntPtr l);
 [DllImport("user32.dll")] public static extern bool EnumWindows(P p, IntPtr l);
 [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint p);
 [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
 [DllImport("user32.dll")] public static extern int GetWindowTextLength(IntPtr h);
 [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr c);
 [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr a, int x,int y,int w,int he,uint f);
 [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr h, IntPtr dc, uint f);
 [DllImport("user32.dll")] public static extern int GetDpiForWindow(IntPtr h);
 [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h,int c);
 [StructLayout(LayoutKind.Sequential)] public struct R { public int L,T,Ri,B; }
 [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out R r);
 [DllImport("dwmapi.dll")] public static extern int DwmGetWindowAttribute(IntPtr h,int a,out R r,int s);
 public static IntPtr Find(uint pid){ IntPtr f=IntPtr.Zero; EnumWindows((h,l)=>{uint p;GetWindowThreadProcessId(h,out p); if(p==pid&&IsWindowVisible(h)&&GetWindowTextLength(h)>0){f=h;return false;} return true;},IntPtr.Zero); return f; }
}
"@
[void][U]::SetProcessDpiAwarenessContext([IntPtr](-4))
$h=[U]::Find($ProcId); if($h -eq [IntPtr]::Zero){"no window";exit 1}
[void][U]::ShowWindow($h,4)
$s=[U]::GetDpiForWindow($h)/96
[void][U]::SetWindowPos($h,[IntPtr]::Zero,20,20,[int]($PxW*$s),[int]($PxH*$s),0x14)
Start-Sleep -Milliseconds 900
$r=New-Object U+R; [void][U]::GetWindowRect($h,[ref]$r)
$e=New-Object U+R; [void][U]::DwmGetWindowAttribute($h,9,[ref]$e,16)
$b=New-Object System.Drawing.Bitmap ($r.Ri-$r.L),($r.B-$r.T)
$g=[System.Drawing.Graphics]::FromImage($b); $dc=$g.GetHdc(); [void][U]::PrintWindow($h,$dc,2); $g.ReleaseHdc($dc)
$c=$b.Clone((New-Object System.Drawing.Rectangle ($e.L-$r.L),($e.T-$r.T),($e.Ri-$e.L),($e.B-$e.T)),$b.PixelFormat)
$c.Save($Out); "$($c.Width)x$($c.Height) scale $s"
