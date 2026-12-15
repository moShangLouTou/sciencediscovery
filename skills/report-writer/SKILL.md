---
name: report-writer
description: Synthesize supplied domain summaries into a report in the requested format. Surface cross-domain connections and contradictions; do not research, analyze, evaluate results or resolve contradictions.
---

# Report Writer Skill

Write from the supplied domain summaries and verified originals. Do not search, run analysis, judge scientific validity or introduce new claims.

## Verify inputs

For knowledge findings, use the supplied sources and evidence. For computation, require evaluated result tables or structured results, generated summary and version receipt. Inspect the delivered files and `handoff.json` when available. Compare paths, row and column counts, group counts, metric labels and cohort descriptions. Return exact missing paths or version conflicts before drafting. Never guess which version is correct.

## Draft

Follow the user's exact format, filename, language, headings, length and citation requirements. When unspecified, use a short summary, relevant findings with sources, limitations and any supported recommendations. Omit inactive domains. Do not add reference quotas, word targets, extra files or empty sections.

Trace each finding to its originating domain and source. Where domains overlap, identify relevant SUPPORTS, CONTRADICTS, INFORMS or INDEPENDENT relationships. Surface contradictions verbatim without resolving or silently merging them. Separate reported results from interpretation. Preserve uncertainty and evaluation limitations.

Use actual graph identities for required provenance. A PMID alone does not establish a DbRecord alias. For registered Papers use their linked Evidence and Claims. Resolve required aliases and publish claims before declaring the artifact. Report unresolved provenance precisely without guessing identifiers.

## Completion and repair scope

- Complete when the report uses the accepted analysis version and its numbers, denominators, statistic labels, ratio directions and citations have been checked.
- A necessary repair is a figure or citation that disagrees with the sources, a missing requested section or format rule, or a claim without support. Correct it in the report.
- A contradiction in the sources or a defect in the analysis is reported to the lead with its location. Do not redo the analysis or resolve it yourself. Stylistic improvements are optional.

## Verify and publish

Check the written report against the evaluated originals for key numbers, denominators, statistic labels, ratio directions and source support. Record the supporting path and row or field for each key quantitative claim in a compact handoff. Check the exact requested path, required ATX headings outside code fences, and explicit length constraints together. Batch corrections and verify changed passages before publication.

Save to the requested output path or use `report-<topic-slug>-<YYYYMMDD>.md` in the output directory by default. Call `declare_artifact` when required. Return the path and final artifact/version IDs for independent review. Include the verdict in the handoff unless required in the report. Use COMPLETE for verified coverage, PARTIAL for gaps and FAILED for major omissions or unsupported claims.
