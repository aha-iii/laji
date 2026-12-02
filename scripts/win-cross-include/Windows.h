/* llvm-mingw cross-build shim: USearch includes <Windows.h> (MSVC casing) but
 * MinGW sysroots ship windows.h. On /mnt/d (NTFS) paths are case-insensitive,
 * so plain #include <windows.h> would resolve back to this file — use include_next.
 */
#pragma once
#include_next <windows.h>
