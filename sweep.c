// Each 32-bit word holds a row, except in the split-column 32x32 layout. Two spare rows handle
// wrapping, three more pad the final vector when the board height isn't divisible by four.
#include <wasm_simd128.h>
typedef unsigned word;
typedef v128_t V;
static word seed[32], boards[2][37], checkpoint[32];

word *input(void) { return seed; }

static inline V carry(V a, V b, V c) { return (a & b) | ((a ^ b) & c); }

#define SELECT(mask, yes, no) wasm_v128_bitselect(yes, no, mask)
#define LEFT(x) (wasm_i32x4_shl(x, 1) | wasm_u32x4_shr(x, n - 1))
#define RIGHT(x) (wasm_u32x4_shr(x, 1) | wasm_i32x4_shl(x, n - 1))

enum Circuit {
    DEAD,
    ALIVE,
    SAME,
    INVERT,
    GENERAL,
    AS_ZERO,
    AS_FOUR,
    BELOW_TWO,
    PARITY,
    MOD_FOUR,
    BELOW_FOUR
};

// Low three bits hold the class. Keep generation counts identical to JS.
static inline __attribute__((always_inline)) word simulate(word n, word rule, word limit,
                                                           enum Circuit circuit,
                                                           unsigned equalPair) {
    const int full = n == 24 || n == 32;
    word *a = boards[0] + 1, *b = boards[1] + 1;
    word mask = ~0u >> (32 - n);
    V valid = wasm_i32x4_splat(mask);
    V tail =
        valid & wasm_i32x4_lt(wasm_i32x4_make(0, 1, 2, 3), wasm_i32x4_splat(((n - 1) & 3) + 1));
    V values[4] = {wasm_i32x4_splat(0), wasm_i32x4_splat(-1)};
    // For each neighbor count select dead, alive, unchanged or inverted.
    unsigned index[9];
    for (int i = 0; i < 9; i++) {
        unsigned birth = (rule >> i) & 1, survive = (rule >> (i + 9)) & 1;
        index[i] = birth + 2 * (birth ^ survive);
    }
    // Store rows [0,6,12,18], [1,7,13,19], ... for the 24-row kernel.
    // Each lane advances down a six-row strip. Only strip ends need shuffles.
    if (n != 32) {
        for (word i = 0; i < n; i++) {
            word row = n == 24 ? (i % 4) * (n / 4) + i / 4 : i;
            checkpoint[i] = a[i] = seed[row] & mask;
        }
    } else {
        // Split even and odd columns into adjacent vectors of eight 16-bit rows.
        // One neighbor is already aligned, the other needs a one-bit rotation.
        for (word i = 0; i < 32; i++) {
            word y = i / 8 + 4 * (i % 8);
            word val = seed[y];
            for (int k = 0; k < 2; k++) {
                word x = (val >> k) & 0x55555555;
                x = (x | (x >> 1)) & 0x33333333;
                x = (x | (x >> 2)) & 0x0f0f0f0f;
                x = (x | (x >> 4)) & 0x00ff00ff;
                x = (x | (x >> 8)) & 0xffff;
                word off = (i / 8) * 8 + k * 4 + (i % 8) / 2;
                if (i & 1)
                    a[off] |= x << 16;
                else
                    a[off] = x;
            }
        }
        for (int j = 0; j < 32; j++)
            checkpoint[j] = a[j];
    }
    word span = 1, age = 0;
#pragma clang loop unroll_count(2)
    for (word t = 1; t <= limit; t++) {
        if (!full) {
            a[-1] = a[n - 1];
            a[n] = a[0];
        }
        V changed = wasm_i32x4_splat(0);
        // Six groups cover 24x24 and eight cover 32x32.
#pragma clang loop unroll_count(8)
        for (word y = 0; y < n; y += 4) {
            V mid = wasm_v128_load(a + y), top, bot;
            V w, r, u, v, p, q;
            if (n == 32) {
                word above = y < 8 ? y + 24 : y - 8, below = y >= 24 ? y - 24 : y + 8;
                top = wasm_v128_load(a + above);
                bot = wasm_v128_load(a + below);
                V side = wasm_v128_load(a + (y ^ 4));
                V st = wasm_v128_load(a + (above ^ 4)), sb = wasm_v128_load(a + (below ^ 4));
                if (y < 8) {
                    top = wasm_i16x8_shuffle(top, top, 7, 0, 1, 2, 3, 4, 5, 6);
                    st = wasm_i16x8_shuffle(st, st, 7, 0, 1, 2, 3, 4, 5, 6);
                }
                if (y >= 24) {
                    bot = wasm_i16x8_shuffle(bot, bot, 1, 2, 3, 4, 5, 6, 7, 0);
                    sb = wasm_i16x8_shuffle(sb, sb, 1, 2, 3, 4, 5, 6, 7, 0);
                }
                w = top ^ bot;
                r = top & bot;
                u = st ^ sb ^ side;
                p = carry(st, sb, side);
                v = y & 4 ? wasm_u16x8_shr(u, 1) | wasm_i16x8_shl(u, 15)
                          : wasm_i16x8_shl(u, 1) | wasm_u16x8_shr(u, 15);
                q = y & 4 ? wasm_u16x8_shr(p, 1) | wasm_i16x8_shl(p, 15)
                          : wasm_i16x8_shl(p, 1) | wasm_u16x8_shr(p, 15);
            } else {
                if (full) {
                    V prev = wasm_v128_load(a + (y ? y - 4 : n - 4));
                    V next = wasm_v128_load(a + (y == n - 4 ? 0 : y + 4));
                    top = y ? prev : wasm_i32x4_shuffle(prev, prev, 3, 0, 1, 2);
                    bot = y == n - 4 ? wasm_i32x4_shuffle(next, next, 1, 2, 3, 0) : next;
                } else {
                    top = wasm_v128_load(a + y - 1);
                    bot = wasm_v128_load(a + y + 1);
                }
                // Sum vertical triples once, then shift both count planes.
                // The middle column uses only top and bottom (w, r).
                w = top ^ bot;
                r = top & bot;
                V low = w ^ mid, high = r | (w & mid);
                u = LEFT(low);
                v = RIGHT(low);
                p = LEFT(high);
                q = RIGHT(high);
            }
            V s = carry(u, v, w);
            V ones = u ^ v ^ w, twos = p ^ q ^ r ^ s;
            V hi = carry(p, q, r), extra = (p ^ q ^ r) & s;
            V fours = circuit == AS_FOUR ? (hi | extra) : (hi ^ extra), eights = hi & extra;
            // For each neighbor count the rule gives 0, 1, mid or ~mid.
            values[2] = mid;
            values[3] = ~mid;
#define G(i) values[index[i]]
#define PAIR(i) (equalPair == (1u << (i)) ? G(i) : SELECT(ones, G(i + 1), G(i)))
#define FOUR(i) SELECT(twos, PAIR(i + 2), PAIR(i))
            V result = SELECT(fours, FOUR(4), FOUR(0));
            // Two carries mean eight. Reuse the zero or four entry when possible.
            switch (circuit) {
            case DEAD:
                result &= ~eights;
                break;
            case ALIVE:
                result |= eights;
                break;
            case SAME:
                result = SELECT(eights, mid, result);
                break;
            case INVERT:
                result = SELECT(eights, ~mid, result);
                break;
            case BELOW_TWO:
                // Any two-weight input or low carry excludes counts zero and one.
                result = PAIR(0) & ~(p | q | r | carry(u, v, w));
                break;
            case PARITY:
                result = PAIR(0);
                break;
            case MOD_FOUR:
                result = FOUR(0);
                break;
            case BELOW_FOUR:
                result = FOUR(0) & ~(fours | eights);
                break;
            case GENERAL:
                result = SELECT(eights, G(8), result);
                break;
            case AS_ZERO:
            case AS_FOUR:
                break;
            }
            V keep = y + 4 >= n ? tail : valid;
            if (!full)
                changed |= (result ^ mid) & keep;
            wasm_v128_store(b + y, result & keep);
        }
        if (full) {
            // With no padding lanes, stop comparing at the first changed group.
            for (word k = 0; k < n; k += 4) {
                changed = wasm_v128_load(a + k) ^ wasm_v128_load(b + k);
                if (wasm_v128_any_true(changed))
                    break;
            }
        }
        if (!wasm_v128_any_true(changed)) {
            for (word i = 0; i < n; i++)
                if (b[i])
                    return t * 8 + 2;
            return t * 8 + 1;
        }
        word j = 0;
        while (j < n && b[j] == checkpoint[j])
            j++;
        if (j == n)
            return t * 8 + 3;
        if (++age == span) {
            for (word i = 0; i < n; i++)
                checkpoint[i] = b[i];
            span *= 2;
            age = 0;
        }
        word *tmp = a;
        a = b;
        b = tmp;
    }
    return limit * 8 + 4;
}

// Compare both the birth and survival bits for a given count.
static inline __attribute__((always_inline)) word specialized(word n, word rule, word limit,
                                                              unsigned equalPair) {
    word eight = (rule >> 8) & 513;
    if ((rule & 513) == eight)
        return simulate(n, rule, limit, AS_ZERO, equalPair);
    if (((rule >> 4) & 513) == eight)
        return simulate(n, rule, limit, AS_FOUR, equalPair);
    switch (eight) {
    case 0:
        return simulate(n, rule, limit, DEAD, equalPair);
    case 513:
        return simulate(n, rule, limit, ALIVE, equalPair);
    case 512:
        return simulate(n, rule, limit, SAME, equalPair);
    default:
        return simulate(n, rule, limit, INVERT, equalPair);
    }
}

static inline __attribute__((always_inline)) word choosePair(word n, word rule, word limit) {
    // Compare counts 0/1, 2/3, 4/5 and 6/7 in both rule masks.
    // If both outcomes agree, that pair can ignore the low count bit.
    // Specialize only the first match to limit generated code size.
    word diff = rule ^ (rule >> 1);
    word matches = ~(diff | (diff >> 9)) & 0x55;
    if (matches & 1)
        return specialized(n, rule, limit, 1);
    if (matches & 4)
        return specialized(n, rule, limit, 4);
    if (matches & 16)
        return specialized(n, rule, limit, 16);
    if (matches & 64)
        return specialized(n, rule, limit, 64);
    return specialized(n, rule, limit, 0);
}

// Match birth and survival separately. Shift comparisons stay within each nine-bit mask.
static inline __attribute__((always_inline)) word selectCircuit(word n, word rule, word limit) {
    const word both = 1 | (1 << 9);
    const word life = 8 | (12 << 9); // B3/S23
    // The default rule is frequent in board sweeps. Let Clang fold its entire table.
    if (rule == life)
        return simulate(n, life, limit, BELOW_FOUR, 0);
    // Repetition with period two or four discards the upper count bits.
    if (!((rule ^ (rule >> 2)) & (0x7f * both)))
        return simulate(n, rule, limit, PARITY, 0);
    if (!((rule ^ (rule >> 4)) & (0x1f * both)))
        return simulate(n, rule, limit, MOD_FOUR, 0);
    // Counts at or above the cutoff always produce a dead cell.
    if (!(rule & (0x1fc * both)))
        return simulate(n, rule, limit, BELOW_TWO, 0);
    if (!(rule & (0x1f0 * both)))
        return simulate(n, rule, limit, BELOW_FOUR, 0);
    return choosePair(n, rule, limit);
}

// Keep the two large specializations in separate WebAssembly functions.
static __attribute__((noinline)) word sweep24(word rule, word limit) {
    return selectCircuit(24, rule, limit);
}

static __attribute__((noinline)) word sweep32(word rule, word limit) {
    return selectCircuit(32, rule, limit);
}

word classify(word n, word rule, word limit) {
    if (n == 24)
        return sweep24(rule, limit);
    if (n == 32)
        return sweep32(rule, limit);
    return simulate(n, rule, limit, GENERAL, 0);
}

// Packed toroidal rows. The final word can contain fewer than 32 cells.
static word wide[3][2048 * 64];
word wideBuffer(word i) { return (word)wide[i]; }

static inline word west(word *row, word x, word stride, word last) {
    return (row[x] << 1) | (x ? row[x - 1] >> 31 : row[stride - 1] >> last);
}
static inline word east(word *row, word x, word stride, word last) {
    return (row[x] >> 1) | (x + 1 < stride ? row[x + 1] << 31 : (row[0] & 1) << last);
}
static inline word majority(word a, word b, word c) { return (a & b) | ((a ^ b) & c); }
static word wideStep(word n, word rows, word rule, word *src, word *dst) {
    word stride = (n + 31) / 32, last = (n - 1) % 32, mask = ~0u >> (31 - last);
    word changed = 0, live = 0;
    for (word y = 0; y < rows; y++) {
        word *b = src + y * stride;
        word *a = (!y && rows == n) ? src + (n - 1) * stride : b - stride;
        word *c = (y + 1 == n) ? src : b + stride;
        for (word x = 0; x < stride; x++) {
            word l = west(a, x, stride, last), r = east(a, x, stride, last);
            word u = l ^ a[x] ^ r, p = majority(l, a[x], r);
            l = west(c, x, stride, last);
            r = east(c, x, stride, last);
            word v = l ^ c[x] ^ r, q = majority(l, c[x], r);
            l = west(b, x, stride, last);
            r = east(b, x, stride, last);
            word w = l ^ r, h = l & r, s = majority(u, v, w);
            word ones = u ^ v ^ w, twos = p ^ q ^ h ^ s, hi = majority(p, q, h),
                 extra = (p ^ q ^ h) & s;
            word result = 0;
            if (rule == 6152)
                result = (ones | b[x]) & twos & ~(hi | extra);
            else {
                word fours = hi ^ extra, eights = hi & extra;
                for (word i = 0; i <= 8; i++) {
                    word gate = (rule >> i) & 513;
                    if (!gate)
                        continue;
                    word match = i == 8 ? eights
                                        : (i & 1 ? ones : ~ones) & (i & 2 ? twos : ~twos) &
                                              (i & 4 ? fours : ~fours) & ~eights;
                    result |= match & (gate == 513 ? ~0u : gate == 1 ? ~b[x] : b[x]);
                }
            }
            if (x + 1 == stride)
                result &= mask;
            dst[y * stride + x] = result;
            live |= result;
            changed |= result ^ b[x];
        }
    }
    return changed ? 0 : live ? 2 : 1;
}
// A horizontal triple is shared by three output rows. Roll its two bit
// planes down a 128-cell strip and count the middle row without its center.
typedef struct {
    V mid, sides, pair, low, high;
} Triple;
static inline Triple triple(const word *row, word x, word stride) {
    const word *p = row + x;
    V mid = wasm_v128_load(p);
    V prev = x ? wasm_v128_load(p - 1)
               : wasm_i32x4_shuffle(wasm_v128_load(row + stride - 4), mid, 3, 4, 5, 6);
    V next = x + 4 < stride ? wasm_v128_load(p + 1)
                            : wasm_i32x4_shuffle(mid, wasm_v128_load(row), 1, 2, 3, 4);
    V left = wasm_i32x4_shl(mid, 1) | wasm_u32x4_shr(prev, 31);
    V right = wasm_u32x4_shr(mid, 1) | wasm_i32x4_shl(next, 31);
    V sides = left ^ right, pair = left & right;
    return (Triple){mid, sides, pair, sides ^ mid, pair | (sides & mid)};
}

static inline V lifeResult(Triple a, Triple b, Triple c) {
    V s = carry(a.low, b.sides, c.low);
    V ones = a.low ^ b.sides ^ c.low;
    V two = a.high ^ b.pair ^ c.high;
    V high = carry(a.high, b.pair, c.high);
    // Exactly one weight-two bit and either odd parity or survival.
    return (ones | b.mid) & (two ^ s) & ~(high | (two & s));
}

// Each worker receives a band plus "steps" rows of halo on both sides.
// Discard one row per side after each step. Interior rows are exact.
word bandRun(word n, word height, word steps, word adaptive) {
    if (n < 128 || n > 2048 || n % 128 || height > 2048 || height <= 2 * steps)
        return 0;
    word stride = n / 32, strips = n / 128;
    if (!adaptive) {
        for (word t = 0; t < steps; t++) {
            word *src = wide[t & 1], *dst = wide[1 - (t & 1)];
            for (word x = 0; x < stride; x += 4) {
                Triple a = triple(src + t * stride, x, stride),
                       b = triple(src + (t + 1) * stride, x, stride);
                for (word y = t + 1; y < height - t - 1; y++) {
                    Triple c = triple(src + (y + 1) * stride, x, stride);
                    wasm_v128_store(dst + y * stride + x, lifeResult(a, b, c));
                    a = b;
                    b = c;
                }
            }
        }
        return 0;
    }
    word dirty[2][64];
    word full = (1u << strips) - 1, skipped = 0;
    for (word i = 0; i < 64; i++)
        dirty[0][i] = full;
    for (word t = 0; t < steps; t++) {
        word *src = wide[t & 1], *dst = wide[1 - (t & 1)];
        word *prev = dirty[t & 1], *next = dirty[1 - (t & 1)];
        for (word block = t / 32; block * 32 < height - t - 1; block++) {
            word lo = block * 32, hi = lo + 32;
            if (lo < t + 1)
                lo = t + 1;
            if (hi > height - t - 1)
                hi = height - t - 1;
            next[block] = 0;
            if (lo >= hi)
                continue;
            word active = full;
            if (t) {
                // A stable tile already has the right bits in both buffers.
                word m = prev[block];
                if (block && lo == block * 32)
                    m |= prev[block - 1];
                if (hi == (block + 1) * 32 && hi < height - t)
                    m |= prev[block + 1];
                active =
                    (m | (m << 1) | (m >> 1) | (m >> (strips - 1)) | (m << (strips - 1))) & full;
                // Count skipped cells, including partial tiles at the halo.
                skipped += (strips - __builtin_popcount(active)) * (hi - lo) * 128;
            }
            while (active) {
                word bit = active & -active, x = __builtin_ctz(active) * 4;
                active -= bit;
                Triple a = triple(src + (lo - 1) * stride, x, stride),
                       b = triple(src + lo * stride, x, stride);
                V change = wasm_i32x4_splat(0);
                for (word y = lo; y < hi; y++) {
                    Triple c = triple(src + (y + 1) * stride, x, stride);
                    V result = lifeResult(a, b, c);
                    change |= result ^ b.mid;
                    wasm_v128_store(dst + y * stride + x, result);
                    a = b;
                    b = c;
                }
                if (wasm_v128_any_true(change))
                    next[block] |= bit;
            }
        }
    }
    return skipped;
}

static void lifeStrips(word n, const word *src, word *dst) {
    word stride = n / 32;
    for (word x = 0; x < stride; x += 4) {
        Triple a = triple(src + (n - 1) * stride, x, stride), b = triple(src, x, stride);
        for (word y = 0; y < n; y++) {
            Triple c = triple(src + (y + 1 == n ? 0 : y + 1) * stride, x, stride);
            V result = lifeResult(a, b, c);
            wasm_v128_store(dst + y * stride + x, result);
            a = b;
            b = c;
        }
    }
}

word wideRun(word n, word rule, word limit, word classifyMode) {
    if (n < 33 || n > 2048)
        return 0;
    word count = n * ((n + 31) / 32), span = 1, age = 0;
    if (!classifyMode && rule == 6152 && n % 128 == 0) {
        for (word t = 0; t < limit; t++)
            lifeStrips(n, wide[t & 1], wide[(t + 1) & 1]);
        return limit * 8 + 4;
    }
    if (classifyMode)
        for (word j = 0; j < count; j++)
            wide[2][j] = wide[0][j];
    for (word t = 1; t <= limit; t++) {
        word *out = wide[t & 1];
        word kind = wideStep(n, n, rule, wide[(t - 1) & 1], out);
        if (!classifyMode)
            continue;
        if (kind)
            return t * 8 + kind;
        word j = 0;
        while (j < count && out[j] == wide[2][j])
            j++;
        if (j == count)
            return t * 8 + 3;
        if (++age == span) {
            for (j = 0; j < count; j++)
                wide[2][j] = out[j];
            span *= 2;
            age = 0;
        }
    }
    return limit * 8 + 4;
}

// Nested OTCA uses a separate instance. The host grows its memory and
// supplies two packed planes outside the regular simulator's static buffers.
static void metaStepBlocked(word n, word *src, word *dst) {
    const word stride = n / 32;
    for (word start = 0; start < n; start += 32) {
        for (word x = 0; x < stride; x += 4) {
            Triple a = triple(src + (start ? start - 1 : n - 1) * stride, x, stride);
            Triple b = triple(src + start * stride, x, stride);
            for (word y = start; y < start + 32; y++) {
                Triple c = triple(src + (y + 1 == n ? 0 : y + 1) * stride, x, stride);
                wasm_v128_store(dst + y * stride + x, lifeResult(a, b, c));
                a = b;
                b = c;
            }
        }
    }
}

// Dense row sweep reuses every row's horizontal triples through a three-row ring.
// Keep only mid, sides and pair; low and high reconstruct in a few bit operations.
typedef struct {
    V mid, sides, pair;
} Compact;
static Compact compactRing[3][512];

static inline Compact compactTriple(V mid, V prev, V next) {
    V left = wasm_i32x4_shl(mid, 1) | wasm_u32x4_shr(wasm_i32x4_shuffle(prev, mid, 3, 4, 5, 6), 31);
    V right =
        wasm_u32x4_shr(mid, 1) | wasm_i32x4_shl(wasm_i32x4_shuffle(mid, next, 1, 2, 3, 4), 31);
    return (Compact){mid, left ^ right, left & right};
}

static inline V compactResult(Compact a, Compact b, Compact c) {
    V alow = a.sides ^ a.mid, ahigh = a.pair | (a.sides & a.mid);
    V clow = c.sides ^ c.mid, chigh = c.pair | (c.sides & c.mid);
    V s = carry(alow, b.sides, clow);
    V ones = alow ^ b.sides ^ clow;
    V two = ahigh ^ b.pair ^ chigh;
    V high = carry(ahigh, b.pair, chigh);
    return (ones | b.mid) & (two ^ s) & ~(high | (two & s));
}

static inline void compactRow(const word *row, word strips, word slot) {
    V first = wasm_v128_load(row), cur = first;
    V prev = wasm_v128_load(row + (strips - 1) * 4);
    for (word k = 0; k + 1 < strips; k++) {
        V next = wasm_v128_load(row + (k + 1) * 4);
        compactRing[slot][k] = compactTriple(cur, prev, next);
        prev = cur;
        cur = next;
    }
    compactRing[slot][strips - 1] = compactTriple(cur, prev, first);
}

static void denseRows(word n, word rows, word band, word *src, word *dst) {
    word stride = n / 32, strips = stride / 4;
    compactRow(band ? src - stride : src + (n - 1) * stride, strips, 2);
    compactRow(src, strips, 0);
    word as = 2, bs = 0, cs = 1, next = 1;

    word y = 0;
    // Keep the last two triples in registers down six rows per strip.
    // Halo rows let us avoid a vertical wrap inside this loop.
    if (band) {
        for (; y + 6 <= rows; y += 6) {
            const word *r = src + (y + 1) * stride;
            word *o = dst + y * stride;
            for (word k = 0; k < strips; k++) {
                Compact a = compactRing[as][k], b = compactRing[bs][k];
#pragma clang loop unroll(full)
                for (word j = 0; j < 6; j++) {
                    Triple t = triple(r + j * stride, k * 4, stride);
                    Compact c = {t.mid, t.sides, t.pair};
                    wasm_v128_store(o + j * stride + k * 4, compactResult(a, b, c));
                    a = b;
                    b = c;
                }
                compactRing[as][k] = a;
                compactRing[bs][k] = b;
            }
        }
        next = y + 1;
    }
    for (; y < rows; y++) {
        const word *row = src + next * stride;
        word *out = dst + y * stride;
        V first = wasm_v128_load(row), cur = first;
        V prev = wasm_v128_load(row + (strips - 1) * 4);
        for (word k = 0; k + 1 < strips; k++) {
            V nxt = wasm_v128_load(row + (k + 1) * 4);
            Compact c = compactTriple(cur, prev, nxt);
            wasm_v128_store(out + k * 4, compactResult(compactRing[as][k], compactRing[bs][k], c));
            compactRing[cs][k] = c;
            prev = cur;
            cur = nxt;
        }
        Compact c = compactTriple(cur, prev, first);
        word k = strips - 1;
        wasm_v128_store(out + k * 4, compactResult(compactRing[as][k], compactRing[bs][k], c));
        compactRing[cs][k] = c;
        word slot = as;
        as = bs;
        bs = cs;
        cs = slot;
        next = !band && next + 1 == n ? 0 : next + 1;
    }
}

static void metaStepDense(word n, word *src, word *dst) { denseRows(n, n, 0, src, dst); }

void metaStep(word n, word *src, word *dst) {
    if (n >= 8192 && n <= 65536 && n % 128 == 0)
        metaStepDense(n, src, dst);
    else
        metaStepBlocked(n, src, dst);
}

// Worker direct entry: arbitrary widths share the packed-wide kernel unless
// the fast B3/S23 dense path applies.
// One exact B3/S23 word for the scalar seam strips, mirroring wideStep's
// specialized rule branch; west/east already wrap the torus seam.
static inline word lifeWord(word *a, word *b, word *c, word x, word stride, word last) {
    word l = west(a, x, stride, last), r = east(a, x, stride, last);
    word u = l ^ a[x] ^ r, p = majority(l, a[x], r);
    l = west(c, x, stride, last);
    r = east(c, x, stride, last);
    word v = l ^ c[x] ^ r, q = majority(l, c[x], r);
    l = west(b, x, stride, last);
    r = east(b, x, stride, last);
    word w = l ^ r, h = l & r, s = majority(u, v, w);
    word ones = u ^ v ^ w, twos = p ^ q ^ h ^ s, hi = majority(p, q, h), extra = (p ^ q ^ h) & s;
    return (ones | b[x]) & twos & ~(hi | extra);
}

// Large B3/S23 boards whose width is not a multiple of 128 keep exact scalar
// strips at both horizontal seams — the wrapping first strip and the tail —
// while every interior 128-cell strip runs the dense SIMD life kernel.
static void mixedStep(word n, word rows, word *src, word *dst) {
    word stride = (n + 31) / 32, last = (n - 1) % 32, mask = ~0u >> (31 - last);
    word tailX = stride & 3 ? (stride / 4) * 4 : stride - 4;
    for (word y = 0; y < rows; y++) {
        word *b = src + y * stride;
        word *a = (!y && rows == n) ? src + (n - 1) * stride : b - stride;
        word *c = (y + 1 == n) ? src : b + stride;
        word *out = dst + y * stride;
        for (word x = 0; x < 4; x++)
            out[x] = lifeWord(a, b, c, x, stride, last);
        for (word x = tailX; x < stride; x++) {
            word r = lifeWord(a, b, c, x, stride, last);
            if (x + 1 == stride)
                r &= mask;
            out[x] = r;
        }
    }
    for (word x = 4; x < tailX; x += 4) {
        Triple a = triple(rows == n ? src + (n - 1) * stride : src - stride, x, stride),
               b = triple(src, x, stride);
        for (word y = 0; y < rows; y++) {
            Triple c = triple(src + (y + 1 == n ? 0 : y + 1) * stride, x, stride);
            wasm_v128_store(dst + y * stride + x, lifeResult(a, b, c));
            a = b;
            b = c;
        }
    }
}

__attribute__((export_name("directStep"))) void directStep(word n, word rule, word *src,
                                                           word *dst) {
    if (rule == 6152 && n % 128 == 0)
        metaStep(n, src, dst);
    else if (rule == 6152 && n >= 1024)
        mixedStep(n, n, src, dst);
    else
        wideStep(n, n, rule, src, dst);
}

// Sparse adaptive B3/S23 kernel for huge toroidal boards.
// Horizontal SIMD strips are 128 cells wide (four 32-bit words); tiles are one
// strip wide by SPARSE_TILE_ROWS rows. Changed tiles seed a one-tile halo the
// next generation, wrapping at both torus seams. Activity is tracked as a
// bitset of up to 512 strips per tile row, with partial final words masked.
#define SPARSE_TILE_ROWS 8
#define SPARSE_MAX_STRIPS 512
#define SPARSE_MAX_WORDS ((SPARSE_MAX_STRIPS + 31) / 32)
#define SPARSE_MAX_BLOCKS (65536 / SPARSE_TILE_ROWS)
#define SPARSE_PROBE 16

// Two ping-pong dirty masks in packed [block][strip word] layout.
static word sparseTiles[2][SPARSE_MAX_BLOCKS * SPARSE_MAX_WORDS];
static word sparseN;
static word sparseCur;
static unsigned char sparseReset = 1;
static word sparseBypass;

static inline void sparseHaloStrips(const word *in, word *out, word words, word strips,
                                    word lastMask) {
    for (word w = 0; w < words; w++)
        out[w] = in[w];
    word last = words - 1, top = (strips - 1) & 31;
    word wrapL = (in[last] >> top) & 1u;
    word carry = wrapL;
    for (word w = 0; w < words; w++) {
        word x = in[w];
        out[w] |= (x << 1) | carry;
        carry = x >> 31;
    }
    word wrapR = in[0] & 1u;
    carry = wrapR << top;
    for (word w = words; w-- > 0;) {
        word x = in[w];
        out[w] |= (x >> 1) | carry;
        carry = (x & 1u) << 31;
    }
    out[last] &= lastMask;
}

static inline void sparseFull(word *row, word words, word lastMask) {
    for (word w = 0; w < words; w++)
        row[w] = w + 1 == words ? lastMask : ~0u;
}

// Reset the tile grid so the next step evaluates the whole board once and
// rebuilds activity from actual cell changes.
static void sparseInit(word n) {
    word strips = n / 128, words = (strips + 31) / 32;
    word blocks = (n + SPARSE_TILE_ROWS - 1) / SPARSE_TILE_ROWS;
    word lastMask = (strips & 31) ? (1u << (strips & 31)) - 1u : ~0u;
    word *row = sparseTiles[0];
    for (word b = 0; b < blocks; b++)
        sparseFull(row + b * words, words, lastMask);
    sparseCur = 0;
    sparseN = n;
    sparseReset = 0;
    sparseBypass = 0;
}

__attribute__((export_name("resetTiles"))) void resetTiles(void) {
    sparseReset = 1;
    sparseBypass = 0;
}

static word evolveRows(word n, word rows, word band, word *src, word *dst) {
    if (n < 128 || n > 65536 || (n & 127))
        return 0;
    if (sparseReset || n != sparseN)
        sparseInit(n);
    word strips = n / 128, stride = n / 32;
    word words = (strips + 31) / 32;
    word blocks = (rows + SPARSE_TILE_ROWS - 1) / SPARSE_TILE_ROWS;
    word lastMask = (strips & 31) ? (1u << (strips & 31)) - 1u : ~0u;
    word totalVecs = rows * strips;
    if (sparseBypass) {
        if (!--sparseBypass)
            sparseReset = 1;
        denseRows(n, rows, band, src, dst);
        return totalVecs;
    }
    word *cur = sparseTiles[sparseCur];
    word *nxt = sparseTiles[sparseCur ^ 1];
    // A neighbour can change outside our local dirty mask.
    if (band) {
        sparseFull(cur, words, lastMask);
        sparseFull(cur + (blocks - 1) * words, words, lastMask);
    }
    word cells = blocks * words;
    for (word i = 0; i < cells; i++)
        nxt[i] = 0;
    word evaluated = 0;
    for (word b = 0; b < blocks; b++) {
        const word *curRow = cur + b * words;
        word active = 0;
        for (word w = 0; w < words; w++)
            active |= curRow[w];
        if (!active)
            continue;
        word lo = b * SPARSE_TILE_ROWS, hi = lo + SPARSE_TILE_ROWS;
        if (hi > rows)
            hi = rows;
        word height = hi - lo;
        word changed[SPARSE_MAX_WORDS];
        for (word w = 0; w < words; w++)
            changed[w] = 0;
        for (word wi = 0; wi < words; wi++) {
            word mask = curRow[wi];
            while (mask) {
                word bit = mask & (0u - mask);
                word s = (wi << 5) + __builtin_ctz(mask);
                mask ^= bit;
                word x = s * 4;
                word above = lo ? lo - 1 : n - 1;
                Triple a = triple(band && !lo ? src - stride : src + above * stride, x, stride);
                Triple bt = triple(src + lo * stride, x, stride);
                V change = wasm_i32x4_splat(0);
                for (word y = lo; y < hi; y++) {
                    word below = !band && y + 1 == n ? 0 : y + 1;
                    Triple c = triple(src + below * stride, x, stride);
                    V result = lifeResult(a, bt, c);
                    change |= result ^ bt.mid;
                    wasm_v128_store(dst + y * stride + x, result);
                    a = bt;
                    bt = c;
                }
                evaluated += height;
                if (wasm_v128_any_true(change))
                    changed[wi] |= bit;
            }
        }
        word any = 0;
        for (word w = 0; w < words; w++)
            any |= changed[w];
        if (any) {
            word halo[SPARSE_MAX_WORDS];
            sparseHaloStrips(changed, halo, words, strips, lastMask);
            word prevBlock = b ? b - 1 : blocks - 1;
            word nextBlock = b + 1 < blocks ? b + 1 : 0;
            word *prow = nxt + prevBlock * words;
            word *crow = nxt + b * words;
            word *nrow = nxt + nextBlock * words;
            for (word w = 0; w < words; w++) {
                word h = halo[w];
                prow[w] |= h;
                crow[w] |= h;
                nrow[w] |= h;
            }
        }
    }
    word nextActive = 0;
    for (word i = 0; i < cells; i++)
        nextActive += __builtin_popcount(nxt[i]);
    sparseCur ^= 1;
    word totalTiles = blocks * strips;
    if (nextActive * 8 >= totalTiles * 5) {
        // Dense play is cheaper than tile dispatch: bypass for a while, then
        // probe again by restoring a full dirty mask before a sparse step.
        // Amortize full probes over 10 dense batches on large partitions.
        sparseBypass = band && n >= 16384 ? 120 : SPARSE_PROBE;
    }
    return evaluated;
}

__attribute__((export_name("sparseStep"))) word sparseStep(word n, word *src, word *dst) {
    return evolveRows(n, n, 0, src, dst);
}

// Each private plane has twelve halo rows at both ends, filled by adjacent workers.
__attribute__((export_name("stripeStep"))) word stripeStep(word n, word rows, word *src,
                                                           word *dst) {
    return evolveRows(n, rows, 1, src, dst);
}

__attribute__((export_name("denseBudget"))) word denseBudget(void) {
    return sparseBypass < 12 ? sparseBypass : 12;
}

// Start with a triangle of extra rows. Each following block picks up
// two saved rows per intermediate generation and computes only new rows.
// 36 rows + 2*12 halo rows fit the 64-row scratch at maximum width.
__attribute__((export_name("stripeBatch"))) word stripeBatch(word n, word rows, word *src,
                                                             word *dst, word steps) {
    const word stride = n / 32, block = 36;
    word work = 0;
    for (word y = 0; y < rows; y += block) {
        word height = rows - y < block ? rows - y : block;
        word *in = src + y * stride;
        if (y)
            in += (steps - 1) * stride;
        else
            in -= (steps - 1) * stride;
        for (word i = 0; i < steps; i++) {
            word count = height + (y ? 0 : 2 * (steps - i - 1));
            word *out = i + 1 == steps ? dst + y * stride : wide[i & 1] + 2 * stride;
            denseRows(n, count, 1, in, out);
            work += count * (n / 128);
            if (i + 1 == steps)
                break;
            word *saved = wide[2] + i * 2 * stride;
            if (y)
                __builtin_memcpy(out - 2 * stride, saved, 2 * stride * sizeof(word));
            if (y + height < rows)
                __builtin_memcpy(saved, out + (count - 2) * stride, 2 * stride * sizeof(word));
            in = y ? out - stride : out + stride;
        }
    }
    sparseBypass -= steps;
    if (!sparseBypass)
        sparseReset = 1;
    return work;
}

// A partial board reads its vertical neighbours from the supplied halo.
__attribute__((export_name("genericStripe"))) void genericStripe(word n, word rows, word rule,
                                                                 word *src, word *dst) {
    if (rule == 6152)
        mixedStep(n, rows, src, dst);
    else
        wideStep(n, rows, rule, src, dst);
}
