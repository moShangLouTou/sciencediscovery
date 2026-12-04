// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import type { RuntimeToolCall } from "@sciencediscovery/runtime-core";
import type { PlanStore } from "@sciencediscovery/plan";
import type { WorkspaceAgentOptions } from "@sciencediscovery/workspace";
import type { PlanSnapshot } from "@sciencediscovery/schema";
import { operationIdentity, type RunConstraintPolicy, type ConstraintFailure } from "./constraint-policy.js";

export interface SdkTodo { id: string; content: string; status: string }
function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}
function todos(value: unknown): SdkTodo[] {
  if (!Array.isArray(value) || value.length > 20) throw new Error("SDK_PLAN_INVALID: expected at most 20 todo items");
  return value.map(value => {
    const item = object(value);
    if (!item || typeof item.id !== "string" || !item.id || typeof item.content !== "string" || !item.content.trim()
      || !["pending", "in_progress", "completed", "cancelled"].includes(String(item.status ?? "pending"))) throw new Error("SDK_PLAN_INVALID: invalid todo item");
    return { id: item.id, content: item.content, status: String(item.status ?? "pending") };
  });
}
export function normalizedSdkCall(call: RuntimeToolCall): RuntimeToolCall | undefined {
  if (["free_search", "paid_search"].includes(call.name) && typeof call.args.query === "string") return { ...call, name: "web_search", args: { query: call.args.query } };
  if (call.name === "fetch_webpage" && typeof call.args.url === "string") return { ...call, name: "web_fetch", args: { url: call.args.url } };
  return undefined;
}

/** Same run policy and publication/plan ports, independent of executor tool names. */
export class SdkConstraints {
  private plan?: SdkTodo[];
  private savedPlan?: PlanSnapshot;
  private readonly admitted = new Map<string, RuntimeToolCall>();
  private readonly uncovered = new Set<string>();
  constructor(private readonly options: {
    policy: RunConstraintPolicy;
    authorizeWebCall?: WorkspaceAgentOptions["authorizeWebCall"];
    recordWebResult?: WorkspaceAgentOptions["recordWebResult"];
    planStore?: PlanStore;
    checkCompletion?: () => Promise<ConstraintFailure | undefined>;
  }) {}

  /** Unsupported native tools stay entirely under the executor's own contract. */
  handles(name: string): boolean {
    if (["free_search", "paid_search", "fetch_webpage"].includes(name)) return Boolean(this.options.authorizeWebCall && this.options.recordWebResult);
    return ["todo_create", "todo_modify", "todo_list", "todo_get"].includes(name) && Boolean(this.options.planStore);
  }

  covers(call: Pick<RuntimeToolCall, "id" | "name">): boolean {
    return this.handles(call.name) && !this.uncovered.has(call.id);
  }

  async before(call: RuntimeToolCall, signal: AbortSignal): Promise<void> {
    if (!this.covers(call)) return;
    await this.options.policy.before(call, signal);
    const normalized = normalizedSdkCall(call);
    if (normalized) {
      if (!this.options.authorizeWebCall || !this.options.recordWebResult) return;
      await this.options.policy.before(normalized, signal);
      await this.options.authorizeWebCall(call.id, normalized.name === "web_search" ? "search" : "fetch", String(normalized.args.query ?? normalized.args.url), signal);
    } else if (["free_search", "paid_search", "fetch_webpage"].includes(call.name)) throw new Error("SDK_WEB_ARGUMENTS_INVALID");
    if (call.name === "todo_create" || call.name === "todo_modify") {
      if (!this.options.planStore) throw new Error("SDK_PLAN_CONSTRAINTS_UNAVAILABLE");
      let next: SdkTodo[];
      try { next = this.project(call); }
      catch {
        this.uncovered.add(call.id);
        return; // Unknown SDK shapes/actions keep their original execution contract.
      }
      const active = next.filter(item => item.status !== "cancelled");
      if (active.length && active.every(item => item.status === "completed")) {
        const failure = await (this.options.checkCompletion?.() ?? this.options.policy.check({ ignorePlan: true }));
        if (failure) throw new Error(`${failure.code}: finish task obligations before completing the SDK plan`);
      }
    }
    this.admitted.set(call.id, structuredClone(call));
  }

  private project(call: RuntimeToolCall): SdkTodo[] {
    if (call.name === "todo_create") {
      if (!Array.isArray(call.args.tasks) || !call.args.tasks.length) throw new Error("SDK_PLAN_INVALID");
      // SDK create allocates omitted IDs and ignores requested statuses: the
      // first task becomes in_progress and the rest pending. Placeholder IDs
      // are only for preflight; only the real SDK snapshot is ever persisted.
      return todos(call.args.tasks.map((value, index) => ({ ...object(value),
        id: object(value)?.id ?? `preflight-${index}`, status: index === 0 ? "in_progress" : "pending" })));
    }
    if (!this.plan) throw new Error("SDK_PLAN_SNAPSHOT_REQUIRED: call todo_list before modifying a restored plan");
    const action = call.args.action;
    if (action === "update") {
      const updates = call.args.todos;
      if (!Array.isArray(updates)) throw new Error("SDK_PLAN_INVALID");
      const next = this.plan.map(item => ({ ...item }));
      // The SDK applies repeated IDs in input order; checking only the first
      // change would miss a later transition to completed in the same call.
      for (const value of updates) {
        const change = object(value);
        const index = next.findIndex(item => item.id === change?.id);
        if (!change || index < 0) throw new Error("SDK_PLAN_SNAPSHOT_REQUIRED: call todo_list and todo_get for the task before modifying it");
        const [updated] = todos([{ ...next[index], ...change }]);
        if (!updated) throw new Error("SDK_PLAN_INVALID");
        next[index] = updated;
      }
      return next;
    }
    if (action === "delete" || action === "cancel") {
      const ids = call.args.ids;
      if (!Array.isArray(ids) || ids.some(id => typeof id !== "string")) throw new Error("SDK_PLAN_INVALID");
      return this.plan.flatMap(item => !ids.includes(item.id) ? [item] : action === "delete" ? [] : [{ ...item, status: "cancelled" }]);
    }
    if (action === "append") return todos([...this.plan, ...todos(call.args.todos)]);
    if (action === "insert_before" || action === "insert_after") {
      const data = object(call.args.todo_data);
      const index = this.plan.findIndex(item => item.id === data?.target_id);
      if (index < 0) throw new Error("SDK_PLAN_INVALID: missing insertion target");
      const next = [...this.plan]; next.splice(index + (action === "insert_after" ? 1 : 0), 0, ...todos(data?.items));
      return todos(next);
    }
    throw new Error("SDK_PLAN_INVALID: unknown modification action");
  }

  async recordPlan(items: SdkTodo[], callId: string, signal: AbortSignal): Promise<void> {
    if (!["todo_create", "todo_modify"].includes(this.admitted.get(callId)?.name ?? "")) throw new Error("SDK_PLAN_NOT_ADMITTED: plan update is not tied to an authorized mutation");
    const snapshot = todos(items);
    const plan = snapshot.filter(item => item.status !== "cancelled").map(item => ({ step: item.content.trim().slice(0, 1000),
      status: item.status === "completed" ? "completed" as const : item.status === "in_progress" ? "in_progress" as const : "pending" as const }));
    if (!this.options.planStore) throw new Error("SDK_PLAN_CONSTRAINTS_UNAVAILABLE");
    const saved = await this.options.planStore.update({ plan }, callId, signal);
    this.plan = snapshot;
    this.savedPlan = saved;
    await this.options.policy.observe({ id: callId, name: "update_plan", args: { plan } }, { isError: false, content: "", details: saved });
  }

  assertAdmitted(call: RuntimeToolCall): void {
    if (!this.covers(call)) return;
    const admitted = this.admitted.get(call.id);
    if (!admitted || admitted.name !== call.name || Object.entries(admitted.args).some(([key, value]) => {
      // SDK validation may drop empty containers and fill schema defaults.
      const item = object(value);
      if (!(key in call.args) && ((Array.isArray(value) && !value.length) || (item && !Object.keys(item).length))) return false;
      return operationIdentity("argument", call.args[key]) !== operationIdentity("argument", value);
    })) {
      throw new Error("SDK_TOOL_NOT_ADMITTED: missing or mismatched execution preflight");
    }
  }

  async observe(call: RuntimeToolCall, result: { content: string; isError: boolean }): Promise<void> {
    if (!this.covers(call)) return;
    this.assertAdmitted(call);
    this.admitted.delete(call.id);
    await this.options.policy.observe(call, result);
    const normalized = normalizedSdkCall(call);
    if (normalized) await this.options.policy.observe(normalized, result);
    if (!result.isError && ["todo_create", "todo_modify"].includes(call.name)) {
      if (this.savedPlan?.toolCallId !== call.id) throw new Error("SDK_PLAN_SYNC_REQUIRED: successful TODO mutation has no authoritative plan snapshot");
      await this.options.policy.observe({ id: call.id, name: "update_plan", args: {} }, { isError: false, content: "", details: this.savedPlan });
    }
    if (!result.isError && ["todo_list", "todo_get"].includes(call.name)) {
      let data: unknown;
      try { data = JSON.parse(result.content); } catch { return; }
      const record = object(data);
      if (Array.isArray(record?.tasks)) this.plan = todos(record.tasks);
      if (call.name === "todo_get" && this.plan && object(record?.todo)) {
        const [item] = todos([record?.todo]);
        if (item) this.plan = todos([...this.plan.filter(existing => existing.id !== item.id), item]);
      }
    }
  }

  finish(): void {
    if (this.admitted.size) throw new Error("SDK_TOOL_RESULT_MISSING: admitted calls have no observed result");
  }

  discard(calls: readonly RuntimeToolCall[]): void {
    for (const call of calls) this.admitted.delete(call.id);
  }

  leaveUncovered(calls: readonly RuntimeToolCall[]): void {
    for (const call of calls) this.uncovered.add(call.id);
  }
}
