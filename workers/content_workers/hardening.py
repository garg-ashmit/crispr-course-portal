"""Process hardening applied INSIDE the sandboxed child before it touches any untrusted file.

Layers (the container adds more: non-root, no capabilities, read-only root filesystem, default seccomp profile):
  1. resource limits (CPU time, memory, file size, open files, processes, no core dumps)
  2. no_new_privs, so nothing the child runs can gain privileges
  3. a seccomp-BPF denylist that removes networking and the syscalls used for escapes (ptrace, mount, namespaces, bpf, ...)
A denylist is weaker than an allowlist; tesseract needs a wide syscall set, so the network and escape syscalls are
what we remove. The no-network guarantee is the important one: the child cannot send the file or anything else anywhere.
"""
from __future__ import annotations

import ctypes
import errno
import os
import platform
import resource
import struct
from dataclasses import dataclass

PR_SET_NO_NEW_PRIVS = 38
PR_SET_SECCOMP = 22
SECCOMP_MODE_FILTER = 2

# BPF opcodes
BPF_LD, BPF_W, BPF_ABS, BPF_JMP, BPF_JEQ, BPF_K, BPF_RET = 0x00, 0x00, 0x20, 0x05, 0x10, 0x00, 0x06
SECCOMP_RET_ALLOW = 0x7FFF0000
SECCOMP_RET_KILL_PROCESS = 0x80000000
SECCOMP_RET_ERRNO = 0x00050000

_ARCH = {
    "x86_64": (0xC000003E, {
        "socket": 41, "connect": 42, "accept": 43, "sendto": 44, "recvfrom": 45, "sendmsg": 46, "recvmsg": 47, "bind": 49,
        "listen": 50, "socketpair": 53, "ptrace": 101, "pivot_root": 155, "chroot": 161, "mount": 165, "umount2": 166,
        "swapon": 167, "reboot": 169, "init_module": 175, "delete_module": 176, "add_key": 248, "request_key": 249,
        "keyctl": 250, "kexec_load": 246, "unshare": 272, "perf_event_open": 298, "recvmmsg": 299, "open_by_handle_at": 304,
        "setns": 308, "process_vm_readv": 310, "process_vm_writev": 311, "sendmmsg": 307, "finit_module": 313,
        "bpf": 321, "userfaultfd": 323, "accept4": 288, "io_uring_setup": 425, "io_uring_enter": 426, "io_uring_register": 427,
    }),
    "aarch64": (0xC00000B7, {
        "socket": 198, "socketpair": 199, "bind": 200, "listen": 201, "accept": 202, "connect": 203, "sendto": 206,
        "recvfrom": 207, "sendmsg": 211, "recvmsg": 212, "accept4": 242, "ptrace": 117, "mount": 40, "umount2": 39,
        "pivot_root": 41, "chroot": 51, "reboot": 142, "init_module": 105, "delete_module": 106, "kexec_load": 104,
        "unshare": 97, "setns": 268, "finit_module": 273, "bpf": 280, "userfaultfd": 282, "perf_event_open": 241,
        "process_vm_readv": 270, "process_vm_writev": 271, "keyctl": 219, "add_key": 217, "request_key": 218,
        "open_by_handle_at": 265, "sendmmsg": 269, "recvmmsg": 243, "io_uring_setup": 425, "io_uring_enter": 426,
        "io_uring_register": 427,
    }),
}


@dataclass(frozen=True)
class Limits:
    cpu_seconds: int = 600
    memory_bytes: int = 4 * 1024**3
    file_bytes: int = 1024**3
    open_files: int = 256
    processes: int = 128


def build_filter(machine: str | None = None) -> bytes:
    arch, calls = _ARCH[machine or platform.machine()]
    nrs = sorted(set(calls.values()))
    ins: list[tuple[int, int, int, int]] = []
    ins.append((BPF_LD | BPF_W | BPF_ABS, 0, 0, 4))                       # arch
    ins.append((BPF_JMP | BPF_JEQ | BPF_K, 1, 0, arch))                   # right arch: skip the kill
    ins.append((BPF_RET | BPF_K, 0, 0, SECCOMP_RET_KILL_PROCESS))
    ins.append((BPF_LD | BPF_W | BPF_ABS, 0, 0, 0))                       # syscall number
    for i, nr in enumerate(nrs):
        # jump to the final "deny" instruction when equal
        ins.append((BPF_JMP | BPF_JEQ | BPF_K, len(nrs) - i, 0, nr))
    ins.append((BPF_RET | BPF_K, 0, 0, SECCOMP_RET_ALLOW))
    ins.append((BPF_RET | BPF_K, 0, 0, SECCOMP_RET_ERRNO | errno.EPERM))
    return b"".join(struct.pack("HBBI", code, jt, jf, k) for code, jt, jf, k in ins)


class _SockFilter(ctypes.Structure):
    _fields_ = [("code", ctypes.c_ushort), ("jt", ctypes.c_ubyte), ("jf", ctypes.c_ubyte), ("k", ctypes.c_uint)]


class _SockFprog(ctypes.Structure):
    _fields_ = [("len", ctypes.c_ushort), ("filter", ctypes.POINTER(_SockFilter))]


def apply_seccomp() -> None:
    raw = build_filter()
    n = len(raw) // 8
    arr = (_SockFilter * n).from_buffer_copy(raw)
    prog = _SockFprog(n, ctypes.cast(arr, ctypes.POINTER(_SockFilter)))
    libc = ctypes.CDLL(None, use_errno=True)
    if libc.prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) != 0:
        raise OSError(ctypes.get_errno(), "prctl(PR_SET_NO_NEW_PRIVS) failed")
    if libc.prctl(PR_SET_SECCOMP, SECCOMP_MODE_FILTER, ctypes.byref(prog)) != 0:
        raise OSError(ctypes.get_errno(), "seccomp filter install failed")


def apply_limits(limits: Limits) -> None:
    resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
    resource.setrlimit(resource.RLIMIT_CPU, (limits.cpu_seconds, limits.cpu_seconds + 5))
    resource.setrlimit(resource.RLIMIT_AS, (limits.memory_bytes, limits.memory_bytes))
    resource.setrlimit(resource.RLIMIT_FSIZE, (limits.file_bytes, limits.file_bytes))
    resource.setrlimit(resource.RLIMIT_NOFILE, (limits.open_files, limits.open_files))
    resource.setrlimit(resource.RLIMIT_NPROC, (limits.processes, limits.processes))


def harden(limits: Limits) -> None:
    os.umask(0o077)
    apply_limits(limits)
    apply_seccomp()
