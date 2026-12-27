//! Locate a terminating JPEG marker in one bounded chunk. The caller owns segment
//! policy, retains a partial marker between chunks and clears scratch after each scan.
#![no_std]
#![forbid(unsafe_op_in_unsafe_fn)]

#[panic_handler]
fn panic(_: &core::panic::PanicInfo) -> ! {
    core::arch::wasm32::unreachable()
}

use core::arch::wasm32::{
    i8x16_bitmask, u8x16_eq, u8x16_splat, v128_and, v128_andnot, v128_any_true, v128_load, v128_or,
};

const LIMIT: usize = 65536;
static mut BLOCK: [u8; LIMIT] = [0; LIMIT];

#[unsafe(no_mangle)]
pub extern "C" fn block() -> *mut u8 {
    (&raw mut BLOCK).cast()
}

// Return the marker offset, or -1 when the caller must continue scanning.
#[unsafe(no_mangle)]
pub extern "C" fn scan(len: usize) -> i32 {
    if len > LIMIT {
        core::arch::wasm32::unreachable()
    }
    // SAFETY: one synchronous caller per private, single-threaded Wasm instance.
    // There are no host imports to mutate the block during a scan.
    let bytes = unsafe { core::slice::from_raw_parts(block(), len) };
    let mut pos = 0;
    while bytes.len() - pos > 16 {
        // SAFETY: both 16-byte loads fit, including the last following byte.
        let at = unsafe { v128_load(bytes.as_ptr().add(pos).cast()) };
        let ff = u8x16_eq(at, u8x16_splat(255));
        if v128_any_true(ff) {
            // A stuffed zero or restart code can never begin another marker.
            // For FF fill, only the final FF in a run may terminate the scan.
            let following = unsafe { v128_load(bytes.as_ptr().add(pos + 1).cast()) };
            let ends = u8x16_eq(following, u8x16_splat(255));
            let zero = u8x16_eq(following, u8x16_splat(0));
            let restart = u8x16_eq(v128_and(following, u8x16_splat(0xf8)), u8x16_splat(0xd0));
            let ignore = v128_or(ends, v128_or(zero, restart));
            let found = i8x16_bitmask(v128_andnot(ff, ignore));
            if found != 0 {
                return (pos + found.trailing_zeros() as usize) as i32;
            }
        }
        pos += 16;
    }
    for pair in bytes[pos..].windows(2) {
        if pair[0] == 255 && !matches!(pair[1], 0 | 0xd0..=0xd7 | 255) {
            return pos as i32;
        }
        pos += 1;
    }
    -1
}
