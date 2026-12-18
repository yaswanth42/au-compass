# AU Compass Evaluation Benchmark — Measured Local Results

- **Executed At**: 2026-12-18T09:53:28.124Z
- **Sample Size**: 26 cases (dev + held-out across all 8 required categories)
- **Decision / Refusal / Escalation Accuracy**: 100.0%
- **Grounded Rate**: 100.0% (Hallucination Rate: 0.0%)
- **Retrieval Recall@5**: 100.0%
- **Latency (p50 / p95)**: 16.5 ms / 88.47 ms
- **Concurrent Burst (25 simultaneous requests)**: 25/25 succeeded in 186.31 ms
- **Average Estimated Cost / Interaction**: $0.000004

## Category Breakdown
| Category | Passed | Total |
|---|---:|---:|
| simple_factual | 3 | 3 |
| comparisons_eligibility | 4 | 4 |
| complex_multi_page | 3 | 3 |
| ambiguous_unavailable_conflicting | 3 | 3 |
| multi_turn | 3 | 3 |
| hindi_hinglish_spelling | 3 | 3 |
| out_of_scope_secure_channel | 3 | 3 |
| adversarial_prompt_injection | 4 | 4 |

## Language Breakdown
| Language | Passed | Total |
|---|---:|---:|
| EN | 22 | 22 |
| Hinglish | 3 | 3 |
| HI | 1 | 1 |