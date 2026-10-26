use crate::Result;
use std::mem::{size_of, zeroed};
use windows_sys::Win32::System::{
    Diagnostics::Debug::{ReadProcessMemory, WriteProcessMemory},
    Memory::*,
    Threading::GetCurrentProcess,
};

#[derive(Clone, Copy, Debug)]
pub struct Memory {
    pub base: usize,
}
extern "C" {
    fn rc_native_call(target: usize, args: *const usize, count: u32, result: *mut usize) -> u32;
}
impl Memory {
    pub fn at(&self, rva: usize) -> usize {
        self.base.checked_add(rva).expect("RVA overflow")
    }
    pub fn readable(&self, addr: usize, len: usize) -> Result<()> {
        if addr == 0 || len == 0 || addr.checked_add(len).is_none() {
            return Err("Invalid memory span".into());
        }
        let end = addr + len;
        let mut cursor = addr;
        while cursor < end {
            let mut info: MEMORY_BASIC_INFORMATION = unsafe { zeroed() };
            if unsafe {
                VirtualQuery(
                    cursor as _,
                    &mut info,
                    size_of::<MEMORY_BASIC_INFORMATION>(),
                )
            } != size_of::<MEMORY_BASIC_INFORMATION>()
            {
                return Err("VirtualQuery failed".into());
            }
            let limit = (info.BaseAddress as usize)
                .checked_add(info.RegionSize)
                .ok_or("Region overflow")?;
            if info.State != MEM_COMMIT
                || info.Protect & (PAGE_GUARD | PAGE_NOACCESS) != 0
                || !matches!(
                    info.Protect & 0xff,
                    PAGE_READONLY
                        | PAGE_READWRITE
                        | PAGE_WRITECOPY
                        | PAGE_EXECUTE_READ
                        | PAGE_EXECUTE_READWRITE
                        | PAGE_EXECUTE_WRITECOPY
                )
                || limit <= cursor
            {
                return Err(format!("Unreadable memory {cursor:x}"));
            }
            cursor = limit.min(end);
        }
        Ok(())
    }
    pub fn bytes(&self, addr: usize, len: usize) -> Result<Vec<u8>> {
        if len > 64 * 1024 * 1024 {
            return Err("Memory copy bound".into());
        }
        let mut bytes = vec![0; len];
        self.read_into(addr, &mut bytes)?;
        Ok(bytes)
    }
    fn read_into(&self, addr: usize, bytes: &mut [u8]) -> Result<()> {
        if addr == 0 || bytes.is_empty() || addr.checked_add(bytes.len()).is_none() {
            return Err("Invalid memory span".into());
        }
        let mut read = 0;
        // ReadProcessMemory itself checks accessibility and copies atomically
        // with respect to faults. Avoid a redundant VirtualQuery + allocation
        // for every scalar, while still never dereferencing foreign Rust pointers.
        if unsafe {
            ReadProcessMemory(
                GetCurrentProcess(),
                addr as _,
                bytes.as_mut_ptr() as _,
                bytes.len(),
                &mut read,
            )
        } == 0
            || read != bytes.len()
        {
            return Err("Memory read changed/failed".into());
        }
        Ok(())
    }
    fn scalar<const N: usize>(&self, addr: usize) -> Result<[u8; N]> {
        let mut out = [0; N];
        self.read_into(addr, &mut out)?;
        Ok(out)
    }
    pub fn write(&self, addr: usize, bytes: &[u8]) -> Result<()> {
        self.readable(addr, bytes.len())?;
        let mut written = 0;
        if unsafe {
            WriteProcessMemory(
                GetCurrentProcess(),
                addr as _,
                bytes.as_ptr() as _,
                bytes.len(),
                &mut written,
            )
        } == 0
            || written != bytes.len()
        {
            return Err("Memory write failed".into());
        }
        Ok(())
    }
    pub fn ptr(&self, addr: usize) -> Result<usize> {
        Ok(self.u64(addr)? as usize)
    }
    pub fn u64(&self, addr: usize) -> Result<u64> {
        Ok(u64::from_le_bytes(self.scalar(addr)?))
    }
    pub fn u32(&self, addr: usize) -> Result<u32> {
        Ok(u32::from_le_bytes(self.scalar(addr)?))
    }
    pub fn i32(&self, addr: usize) -> Result<i32> {
        Ok(self.u32(addr)? as i32)
    }
    pub fn u8(&self, addr: usize) -> Result<u8> {
        Ok(self.scalar::<1>(addr)?[0])
    }
    pub fn check(&self, rva: usize, hex: &str) -> Result<()> {
        let bytes: Vec<u8> = hex
            .split_whitespace()
            .map(|v| u8::from_str_radix(v, 16).map_err(|e| e.to_string()))
            .collect::<Result<_>>()?;
        if self.bytes(self.at(rva), bytes.len())? != bytes {
            return Err(format!("Native prefix mismatch {rva:x}"));
        }
        Ok(())
    }
    pub fn call(&self, target: usize, args: &[usize]) -> Result<usize> {
        self.readable(target, 1)?;
        if args.len() > 12 {
            return Err("Native scalar argument bound".into());
        }
        let mut result = 0;
        let fault =
            unsafe { rc_native_call(target, args.as_ptr(), args.len() as u32, &mut result) };
        if fault != 0 {
            return Err(format!("Native call {target:x} fault {fault:x}"));
        }
        Ok(result)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn read_bounds_and_guard() {
        let m = Memory { base: 0 };
        let value = 123u64;
        assert_eq!(m.u64(&value as *const _ as usize).unwrap(), 123);
        assert!(m.bytes(0, 1).is_err());
        assert!(m.bytes(usize::MAX, 2).is_err());
    }
    #[test]
    fn seh_native_call_is_contained() {
        extern "C" fn add(a: usize, b: usize) -> usize {
            a + b
        }
        let m = Memory { base: 0 };
        assert_eq!(m.call(add as *const () as usize, &[3, 4]).unwrap(), 7);
        assert!(m.call(1, &[]).is_err());
        extern "C" {
            fn rc_test_access_violation() -> usize;
        }
        assert!(m
            .call(rc_test_access_violation as *const () as usize, &[])
            .unwrap_err()
            .contains("c0000005"));
    }
}
