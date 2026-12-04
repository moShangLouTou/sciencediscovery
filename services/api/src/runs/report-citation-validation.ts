// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import { CitationValidationError } from "@sciencediscovery/memory";
import type { ComposerReference } from "@sciencediscovery/schema";
import { ArtifactPublicationError } from "@sciencediscovery/workspace";
import { assertReportCitationContract } from "./report-citations.js";

/** One publication scope per run/child. A service outage needs operator recovery,
 * not another file name or a batch of publication probes in the same run. */
export function createReportCitationValidator(options: {
  enabled: boolean;
  validateReferences: (references: readonly ComposerReference[]) => Promise<string[]>;
}) {
  let unavailable: ArtifactPublicationError | undefined;
  return async (report: { kind: string; body: string; references: readonly ComposerReference[] }): Promise<void> => {
    if (!options.enabled || !["markdown", "latex", "report"].includes(report.kind)) return;
    if (unavailable) throw unavailable;
    assertReportCitationContract(report.kind, report.body, report.references, true);
    const used = report.references.filter(reference => report.body.includes(`[${reference.label}]`));
    if (!used.length) return;
    let missing: string[];
    try {
      missing = await options.validateReferences(used);
    } catch (error) {
      unavailable = new ArtifactPublicationError({
        code: "ARTIFACT_CITATION_VALIDATION_UNAVAILABLE", retryable: false, recovery: "restore_service",
        message: `Report publication blocked: citation validation service failed${error instanceof CitationValidationError && error.httpStatus ? ` (HTTP ${error.httpStatus})` : ""}.`,
        causeCode: error instanceof CitationValidationError ? error.code : "internal_error",
        ...(error instanceof CitationValidationError && error.httpStatus ? { httpStatus: error.httpStatus } : {}),
        ...(error instanceof CitationValidationError && error.instruction ? { serviceInstruction: error.instruction } : {}),
        guidance: "Stop publication attempts in this run and report the infrastructure blocker. Keep the report and registered references. "
          + "Changing report text, aliases, file names or publishing probes cannot repair the service. "
          + "An operator must restore the authenticated /query/validate-citations endpoint with matching API/sidecar versions; start a new run afterward. Do not skip citation validation.",
      });
      throw unavailable;
    }
    if (missing.length) throw new ArtifactPublicationError({
      code: "ARTIFACT_CITATION_UNRESOLVED", retryable: true, missingAliases: missing,
      message: "Report references no longer resolve to registered source/Claim relationships in this Project.",
      guidance: "Re-register the source evidence and claims, update the report aliases, then retry publication.",
    });
  };
}
