# Benchmark results

These measurements are local development snapshots. Results depend on the runtime, hardware, input, and options.

## Parser, block, inline, and renderer fast paths: December 22, 2026

Environment: Node.js 24.22.1, macOS arm64, Vitest 4.1.12 (`--no-file-parallelism --maxWorkers=1`), compared against `marked` 12.x and `markdown-it` 14.x (with `markdown-it-task-lists` for GFM). Baseline: commit `51c2aa9`.

All 15 tracked workloads outperform the fastest competitor (`markdown-it` or `marked`) by **1.16×–2.74×** (and up to **3.80×** vs `markdown-it` / **3.42×** vs `marked`), and all 13 `bench:inline-indexes` A/B workloads outperform `51c2aa9` by **1.40×–4.29×** with exact output parity.

### Basic Markdown (`test/benchmarks/basic.bench.ts`, ops/sec, higher is better)

| Sample | neo.markdown (`51c2aa9`) | neo.markdown (after) | marked | markdown-it | vs fastest competitor |
|---|---:|---:|---:|---:|---:|
| Simple text | 320,775 | **1,326,441** | 496,800 | 862,757 | **1.54× faster** |
| Paragraph and inline elements | 128,123 | **421,318** | 225,728 | 299,292 | **1.41× faster** |
| Headings | 483,356 | **1,499,309** | 482,780 | 759,269 | **1.97× faster** |
| Nested lists | 109,394 | **421,683** | 140,480 | 364,007 | **1.16× faster** |
| Fenced code | 188,143 | **415,389** | 260,383 | 258,056 | **1.60× faster** |
| Mixed document | 37,767 | **128,046** | 56,943 | 98,731 | **1.30× faster** |

### GFM features (`test/benchmarks/gfm.bench.ts`, ops/sec, higher is better)

| Sample | neo.markdown (`51c2aa9`) | neo.markdown (after) | marked | markdown-it | vs fastest competitor |
|---|---:|---:|---:|---:|---:|
| Strikethrough | 328,228 | **825,592** | 454,387 | 618,101 | **1.34× faster** |
| Task lists | 138,446 | **539,092** | 157,697 | 212,856 | **2.53× faster** |
| Tables | 152,589 | **422,583** | 144,650 | 191,979 | **2.20× faster** |
| Aligned tables | 218,861 | **643,758** | 191,638 | 245,861 | **2.62× faster** |
| Extended autolinks | 158,906 | **427,939** | 316,537 | 112,545 | **1.35× faster** |
| Mixed GFM document | 61,804 | **195,347** | 68,655 | 71,378 | **2.74× faster** |

### Generated documents (`test/benchmarks/large-documents.bench.ts`, ops/sec, higher is better)

| Input | Bytes | neo.markdown (`51c2aa9`) | neo.markdown (after) | marked | markdown-it | vs fastest competitor |
|---|---:|---:|---:|---:|---:|---:|
| Small | 3,976 | 4,391 | **16,088** | 6,147 | 9,702 | **1.66× faster** |
| Medium | 20,221 | 878 | **3,269** | 1,244 | 1,930 | **1.69× faster** |
| Large | 82,111 | 187 | **813** | 309 | 485 | **1.68× faster** |

### Inline-indexes A/B comparison (`lpm run bench:inline-indexes -- 51c2aa9`, median µs, lower is better)

| Workload | `51c2aa9` (µs) | After (µs) | Speedup |
|---|---:|---:|---:|
| Inline plain control | 0.148 | **0.058** | **2.55×** |
| Inline emphasis | 1.734 | **0.575** | **3.01×** |
| Inline sparse emphasis | 12.781 | **9.126** | **1.40×** |
| Inline unmatched emphasis | 33.271 | **9.107** | **3.65×** |
| Inline escapes | 0.806 | **0.284** | **2.83×** |
| Inline code spans | 1.024 | **0.349** | **2.94×** |
| Inline links | 1.960 | **0.677** | **2.89×** |
| Inline GFM email | 1.658 | **0.665** | **2.49×** |
| Inline GFM deletion | 1.474 | **0.410** | **3.60×** |
| Parse short emphasis | 3.267 | **0.803** | **4.07×** |
| Parse sparse emphasis | 26.579 | **13.514** | **1.97×** |
| Parse 100 emphasized paragraphs | 314.309 | **73.256** | **4.29×** |
| Parse mixed document | 1,230.284 | **320.915** | **3.83×** |

### Selective bundle sizes (`lpm run check:tree-shaking`, minified ESM)

The char-code fast paths and lookup tables add ~20% to minified bundle size compared with `51c2aa9` (default parser `83,650 B / 29,553 B gzip` → `103,797 B / 35,721 B gzip`; selective `/core` `69,857 B` → `85,409 B`), while preserving all module tree-shaking boundaries and the 18% selective gzip reduction:

- Default parser: 103,797 bytes (35,721 gzip)
- Selective `/core` (`heading` + `paragraph`): 85,409 bytes (29,351 gzip, 18% gzip reduction)
- CommonMark preset: 98,571 bytes (33,976 gzip)
- GFM preset: 103,883 bytes (35,748 gzip)
- Sanitized entry: 264,252 bytes (94,869 gzip)

## Inline indexes: September 22, 2026

Version 3.0.0 now skips syntax indexes for inline input that needs none, including emphasis and escaped punctuation.
The tokenizer shares empty indexes and still creates independent output tokens. Custom rules run on every call.
Inputs with indexed syntax retain the existing scan.

The baseline is commit `155b3cc78adc5b706ffe74cdd645b62c538ed1bb`. Both versions use identical esbuild settings and reused GFM parser instances.
The harness checks exact token or HTML equality before timing each fixture.
Each version receives three 100 ms warmups and seven samples of at least 150 ms. Sample order alternates between versions.
The table shows median microseconds per operation. Lower times are better.

Environment: Node.js 26.5.0, macOS arm64, Apple M5 Pro, 48 GiB RAM.
Raw samples and system metadata are in [inline-indexes-results.json](test/benchmarks/inline-indexes-results.json).

| Workload | Before (µs) | After (µs) | Speedup |
|---|---:|---:|---:|
| Inline plain text control | 0.172 | 0.170 | 1.01× |
| Inline emphasis | 2.245 | 1.999 | 1.12× |
| Inline sparse emphasis | 27.263 | 14.643 | 1.86× |
| Inline unmatched emphasis | 35.909 | 34.081 | 1.05× |
| Inline escaped punctuation | 1.009 | 0.801 | 1.26× |
| Inline code spans | 1.218 | 1.282 | 0.95× |
| Inline links | 2.203 | 2.126 | 1.04× |
| Inline GFM email | 1.675 | 1.658 | 1.01× |
| Inline GFM deletion | 1.569 | 1.571 | 1.00× |
| Parse short emphasis | 3.663 | 3.310 | 1.11× |
| Parse sparse emphasis | 40.673 | 29.562 | 1.38× |
| Parse 100 emphasized paragraphs | 358.205 | 326.499 | 1.10× |
| Parse mixed document | 1375.194 | 1300.010 | 1.06× |

Sparse emphasis uses 2,827 bytes of prose with one strong span. The mixed document repeats headings, emphasis, lists, code, links, and blockquotes.
The largest improvement occurs when long paragraphs need emphasis parsing but no syntax indexes.
Indexed inputs gain little from this change. The code-span fixture was about 5% slower in this run.
The eligibility check adds a scan before building indexes for these inputs.
These measurements cover parsing and tokenization after warmup. They exclude rendering plugins, sanitizer work, browser layout, and cold imports.

Run from the package directory:

```sh
lpm run bench:inline-indexes -- 155b3cc78adc5b706ffe74cdd645b62c538ed1bb /tmp/inline-indexes-results.json
```

The harness reads the baseline from Git into a temporary directory and removes that directory after the run.
It leaves the checkout unchanged. The following sections retain the August 8 measurements for version 2.0.0.

## Method: August 8, 2026

- Package: `@lpm.dev/neo.markdown` 2.0.0
- Date: August 8, 2026
- Runtime: Node.js 26.5.0
- Platform: macOS 26.5.2, arm64
- Runner: Vitest 3.2.7 benchmark mode
- Comparisons: marked 12.0.2 and markdown-it 14.3.0
- Lifecycle: one configured parser instance is reused by each benchmark
- GFM: enabled for all three parsers; markdown-it uses `linkify` and `markdown-it-task-lists`

The parsers intentionally emit small presentation differences, such as `<s>` versus `<del>`, table-alignment attributes, checkbox attribute order, and insignificant whitespace. The preflight guard canonicalizes only those differences before requiring equal output.

## Observed throughput

Values are operations per second from one local run. Higher is better.

### Basic Markdown

| Sample | neo.markdown | marked | markdown-it |
|---|---:|---:|---:|
| Simple text | 782,641 | 458,493 | 819,828 |
| Paragraph and inline elements | 283,574 | 213,300 | 274,419 |
| Headings | 626,105 | 492,098 | 687,680 |
| Nested lists | 201,314 | 133,144 | 358,647 |
| Fenced code | 242,411 | 239,391 | 238,869 |
| Mixed document | 73,094 | 43,579 | 66,185 |

### GFM features

| Sample | neo.markdown | marked | markdown-it |
|---|---:|---:|---:|
| Strikethrough | 399,189 | 234,460 | 213,691 |
| Task lists | 99,436 | 80,764 | 94,422 |
| Tables | 107,633 | 68,527 | 103,078 |
| Aligned tables | 133,481 | 83,138 | 135,017 |
| Extended autolinks | 90,731 | 110,926 | 35,275 |
| Mixed GFM document | 43,365 | 29,748 | 33,308 |

### Generated documents

| Input | Bytes | neo.markdown | marked | markdown-it |
|---|---:|---:|---:|---:|
| Small | 3,976 | 5,631 | 4,830 | 7,419 |
| Medium | 20,221 | 1,057 | 933 | 1,503 |
| Large | 82,111 | 266 | 210 | 341 |

## Interpretation

This corrected run does not support the previous percentage claims or the claim that neo.markdown scales better on large documents. Neo was fastest on seven of twelve basic/GFM samples, although several margins were small, and it remained materially slower on lists and generated documents. Results can vary with runtime, CPU state, parser versions, and benchmark duration.

## Selective bundle check

The automated bundle check includes production dependencies and compares minified ESM output. The default parser measured 10,170 bytes gzipped. A selective `/core` parser measured 8,109 bytes gzipped, a 20% reduction. The `/sanitized` entry measured 106,009 bytes gzipped.

```bash
lpm run build
lpm run check:tree-shaking
```

## Run the benchmarks

```bash
lpm run bench -- --run
```

Run one suite:

```bash
lpm run bench -- --run test/benchmarks/gfm.bench.ts
```

The tracked suites are:

- `test/benchmarks/basic.bench.ts`
- `test/benchmarks/gfm.bench.ts`
- `test/benchmarks/large-documents.bench.ts`
