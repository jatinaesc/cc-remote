@echo off
rem Builds CCRemote.exe with the C# compiler built into Windows (.NET Framework 4).
"%WINDIR%\Microsoft.NET\Framework64\v4.0.30319\csc.exe" /nologo /target:winexe /optimize /out:"%~dp0CCRemote.exe" /r:System.Windows.Forms.dll /r:System.Drawing.dll "%~dp0CcRemoteTray.cs"
