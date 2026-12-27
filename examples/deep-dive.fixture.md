# Wednesday Deep Dive: 2026-12-23

## \[Synthetic\] Evaluating LLM Agents with Deterministic Replay Harnesses

Status: Published: every statement below passed verification.

> Generated with the offline mock model: the analysis and lesson are extractive placeholders, not model reasoning.

*arXiv 2612.90001v2 · first published 2026-12-10 · this version 2026-12-18 · preprint (not peer reviewed as far as recorded) · source access: full text (HTML) of this version, analysed from a bounded selection of its sections · about 20 min*

### Executive takeaway

We propose a replay harness for LLM agent evaluation that records tool calls and replays them deterministically. *(abstract)*

### Problem and prerequisites

Tool-using LLM agents are hard to test because the tools they call return different results from one run to the next. *(§1 Introduction, ¶1)*

### Existing approaches

Record-and-replay testing is established for web applications, where HTTP traffic is captured once and served from a cassette in later runs. *(§2 Related Work, ¶1)*

### Innovation

We propose a replay harness for LLM agent evaluation that records tool calls and replays them deterministically. *(abstract)*

### Methodology

We evaluate on a synthetic benchmark of 3 agent test suites with 40 tasks each, covering web search, code execution and calendar tools. *(§4 Experimental Setup, ¶1)*

### Benchmark results

On a synthetic benchmark the authors report 31% fewer flaky test failures. *(abstract)*

| Metric | Value | Unit | Baseline | Condition | Source |
|---|---|---|---|---|---|
| reported result | 31% | - | not stated | - | abstract |

Results are reported by the authors; they are not independent measurements.

### Critique and limitations

The evaluation uses only synthetic suites, so the results may not transfer to production agents with larger tool catalogs. *(§6 Limitations, ¶1)*

- *Reviewer note:* The provided sections do not report an independent replication of these results.

### Artifacts and reproducibility

The recording proxy is implemented as a thin wrapper around each tool client, so agents need no code changes to be recorded. *(§3.2 Replay, ¶1)*

### Practical engineering and QA implications

*Interpretation:* Teams testing similar systems could evaluate whether this approach fits their own pipelines. *(abstract)*

### Illustrative sketch (original)

*Illustrative example written for this lesson: not from the paper, not executed.* An original illustration of where such a check could sit in a test suite; it is not from the paper and was not executed.

```ts
export function isStable(runs: boolean[]): boolean {
  return runs.every((r) => r === runs[0]);
}
```

### Knowledge check

1. What does the paper state in its innovation part?
2. What does the paper state in its problem part?
3. What does the paper state in its prior approaches part?

### Answers

1. We propose a replay harness for LLM agent evaluation that records tool calls and replays them deterministically. *Why:* Taken directly from the verified claim. *(abstract)*
2. Tool-using LLM agents are hard to test because the tools they call return different results from one run to the next. *Why:* Taken directly from the verified claim. *(§1 Introduction, ¶1)*
3. Record-and-replay testing is established for web applications, where HTTP traffic is captured once and served from a cassette in later runs. *Why:* Taken directly from the verified claim. *(§2 Related Work, ¶1)*

## Original sources

- [\[Synthetic\] Evaluating LLM Agents with Deterministic Replay Harnesses (arXiv abstract page)](https://arxiv.org/abs/2612.90001v2)
- [HTML full text of this version](https://arxiv.org/html/2612.90001v2)
- Access: full text (HTML) of this version, analysed from a bounded selection of its sections. 11 sections, 21 paragraphs, 1 tables
- Sections cited: abstract; §1 Introduction, ¶1; §2 Related Work, ¶1; §3.2 Replay, ¶1; §4 Experimental Setup, ¶1; §6 Limitations, ¶1

## Run details

Candidates considered: 3. Full-text attempts: \[Synthetic\] Evaluating LLM Agents with Deterministic Replay Harnesses (full\_text: 11 sections, 21 paragraphs, 1 tables).

Model calls: 5 (mock); cost committed $0.026893, actual $0.026893 (synthetic pricing); tokens 12709 in / 3546 out; month to date $0.000000.

<!-- report report_7e5ecb19-fa7d-441f-aa76-972ac51ededb rev 1 run run_fbc4e858-15bc-4a22-9f9c-1d769d464617 schema deep-dive-report-v1 -->
