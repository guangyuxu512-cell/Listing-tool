"""Keep simultaneous verification attempts for one browser port separate."""
from contextlib import contextmanager
import ctypes
import sys


@contextmanager
def slider_profile_lock(port):
    if sys.platform != 'win32' or not isinstance(port, int) or not 1024 <= port <= 65535:
        yield False
        return
    kernel = ctypes.WinDLL('kernel32', use_last_error=True)
    kernel.CreateMutexW.argtypes = [ctypes.c_void_p, ctypes.c_int, ctypes.c_wchar_p]
    kernel.CreateMutexW.restype = ctypes.c_void_p
    kernel.WaitForSingleObject.argtypes = [ctypes.c_void_p, ctypes.c_uint32]
    kernel.WaitForSingleObject.restype = ctypes.c_uint32
    kernel.ReleaseMutex.argtypes = [ctypes.c_void_p]
    kernel.CloseHandle.argtypes = [ctypes.c_void_p]
    handle = kernel.CreateMutexW(None, False, f'Global\\SiyuJstSliderPort-{port}')
    if not handle:
        yield False
        return
    acquired = False
    try:
        # WAIT_ABANDONED also grants ownership; the previous holder has exited.
        acquired = kernel.WaitForSingleObject(handle, 0) in (0, 0x80)
        yield acquired
    finally:
        if acquired:
            kernel.ReleaseMutex(handle)
        kernel.CloseHandle(handle)
