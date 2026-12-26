// Studio benchmark only. JavaScript supplies well-formed UTF-16 blocks.
use std::cell::RefCell;

const BLOCK: usize = 16_384;
thread_local! {
    static INPUT: RefCell<[u16; BLOCK]> = const { RefCell::new([0; BLOCK]) };
    static OFFSETS: RefCell<[u16; BLOCK]> = const { RefCell::new([0; BLOCK]) };
    static PARSER: RefCell<Parser> = RefCell::default();
}

#[derive(Default)]
struct Parser {
    emitted: usize,
    total: usize,
    row: usize,
    field: usize,
    commas: usize,
    quoted: bool,
    after_quote: bool,
}

impl Parser {
    fn scan(&mut self, input: &[u16], offsets: &mut [u16]) -> i32 {
        self.emitted = 0;
        for (i, &unit) in input.iter().enumerate() {
            // A surrogate pair contributes four UTF-8 bytes even if split across calls.
            let width = match unit {
                0..=0x7f => 1,
                0x80..=0x7ff | 0xd800..=0xdfff => 2,
                _ => 3,
            };
            self.total += width;
            if self.total > 20 * 1024 * 1024 {
                return -1;
            }
            if self.total == 3 && unit == 0xfeff {
                continue;
            }
            let row_end = !self.quoted && matches!(unit, 10 | 13);
            if !row_end {
                self.row += width;
                if self.row > 1024 * 1024 {
                    return -2;
                }
            }
            if unit == 34 {
                if self.after_quote {
                    self.field += 1;
                } else if !self.quoted && self.field > 0 {
                    return -3;
                }
                self.after_quote = self.quoted;
                self.quoted = !self.quoted;
            } else if row_end || (!self.quoted && unit == 44) {
                offsets[self.emitted] = i as u16;
                self.emitted += 1;
                self.after_quote = false;
                self.field = 0;
                if row_end {
                    self.row = 0;
                    self.commas = 0;
                } else {
                    self.commas += 1;
                    if self.commas >= 256 {
                        return -4;
                    }
                }
            } else {
                if self.after_quote {
                    return -3;
                }
                self.field += width;
            }
            if self.field > 128 * 1024 {
                return -5;
            }
        }
        self.emitted as i32
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn input() -> *mut u16 {
    INPUT.with_borrow_mut(|data| data.as_mut_ptr())
}

#[unsafe(no_mangle)]
pub extern "C" fn offsets() -> *const u16 {
    OFFSETS.with_borrow(|data| data.as_ptr())
}

#[unsafe(no_mangle)]
pub extern "C" fn scan(length: usize, first: bool, last: bool) -> i32 {
    PARSER.with_borrow_mut(|state| {
        if first {
            *state = Parser::default();
        }
        let count = INPUT
            .with_borrow(|input| OFFSETS.with_borrow_mut(|out| state.scan(&input[..length], out)));
        if last && state.quoted && count >= 0 {
            -3
        } else {
            count
        }
    })
}

// A later syntax error leaves all earlier delimiters readable in this block.
#[unsafe(no_mangle)]
pub extern "C" fn emitted() -> usize {
    PARSER.with_borrow(|state| state.emitted)
}
