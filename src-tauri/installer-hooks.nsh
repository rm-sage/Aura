; Aura NSIS installer hooks (wired via tauri.conf.json > bundle.windows.nsis.installerHooks).
;
; PREINSTALL runs immediately before the installer extracts files (including
; aura.exe). Since Aura moved its large binaries (libmpv / ffmpeg / ffprobe) to
; on-demand downloads, the installer shrank from ~314 MB to a few MB and now
; reaches the aura.exe overwrite almost instantly during an auto-update — faster
; than the just-closed app and its WebView2 helper processes can release the
; file lock. The symptom is NSIS's "error opening file for writing: aura.exe".
;
; The old fat installer never hit this because extracting ~300 MB of bundled
; binaries first gave the exiting process several seconds to let go. We restore
; that delay deterministically, without re-bloating every update: pause briefly
; so the old process and its child handles are gone before extraction begins.
; A few seconds on an install/update is imperceptible; the app's own shutdown is
; bounded to ~2.5 s, so this comfortably outlasts it.
!macro NSIS_HOOK_PREINSTALL
  DetailPrint "Waiting for any previous Aura instance to close..."
  Sleep 3000
!macroend

; POSTINSTALL: tell Explorer the app's icon changed. Windows keeps its own
; icon cache keyed by the exe path, and an update that ships a new icon in the
; same aura.exe kept showing the OLD one on the taskbar and in Start until
; that cache was rebuilt. SHChangeNotify(SHCNE_ASSOCCHANGED) flushes it, and
; ie4uinit -show (Windows 10 and 11) refreshes the per-user icon cache, run
; hidden through nsExec. The installer is 32-bit, so System32 would be
; redirected to SysWOW64, which has no ie4uinit: Sysnative is the real
; System32 from a 32-bit process. Both are best effort: a failure changes
; nothing.
!macro NSIS_HOOK_POSTINSTALL
  System::Call 'shell32::SHChangeNotify(i 0x08000000, i 0, p 0, p 0)'
  StrCpy $1 "$WINDIR\Sysnative\ie4uinit.exe"
  IfFileExists $1 +2 0
    StrCpy $1 "$WINDIR\System32\ie4uinit.exe"
  nsExec::Exec '"$1" -show'
  Pop $1
!macroend
