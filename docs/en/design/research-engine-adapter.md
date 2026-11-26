# Research engine adapter boundary

Status: implemented for the experimental local research mode. This note
describes what the code does today; it is not a plan for a second engine.

## Why the boundary exists

The conversation research mode used to keep SD lifecycle policy and ScienceFlow
mechanics in one module (`local-research.ts`). That made the SD-owned rules — one
durable operation, cancellation ownership, "a stop or cancel during preparation
must never launch", "an unreadable run is unknown, never relaunched", and
"delivery retry never reruns research" — inseparable from ScienceFlow's Python
pilot, on-disk control records and result format.

The refactor splits the two without changing persisted records, tool or HTTP
contracts, configuration, or observable behaviour.

## Where each part lives

| Module | Owns |
| --- | --- |
| `services/api/src/research/engine-adapter.ts` | Engine-neutral types: the operation record fields the lifecycle reads, stop/delivery progress, the adapter interface and the neutral state transitions |
| `services/api/src/research/operation-lifecycle.ts` | The shared control flow: preparation-window aborts, pre-launch re-checks, the bounded observation loop, unknown-without-a-record, terminal delivery reconciliation, stop request vs confirmed stop, conversation cancellation, and single-flight delivery retry |
| `services/api/src/scienceflow/engine-adapter.ts` | The ScienceFlow adapter: dynamic input staging, prepared-task asset materialisation, model-freeze check, the Python pilot launch and receipt mapping, control-record/stage/progress reads, the Python stop program, and result publication through `result-delivery.ts` |
| `services/api/src/scienceflow/local-research.ts` | SF domain on top of the adapter: accepted-request validation, task catalog and preparation, experiment proposals, result groups and best/selected relations, research-line budgets, plan publication, views |

The adapter is injected where the service is built:

```ts
createLocalResearchService({ store, settings }, { adapter })
```

`adapter` is optional. When absent, the service builds
`createScienceFlowEngineAdapter(...)` from its existing dependencies, so the
production path and every existing test are unchanged. A substituted adapter
receives each operation record and a small writer (`get`/`mutate`) on the calls
that persist engine facts. The shared lifecycle and the adapter interface need
no ScienceFlow path, Python interpreter or model configuration.

This is not yet full service-level neutrality. `createLocalResearchService` is
still the ScienceFlow entry point: its `start` resolves the Session's SD model
through `resolveResearchPilotModel`, validates the SF research profile, and
persists the SF-shaped operation record and launch facts before the lifecycle
runs. Substituting only `adapter` changes the engine behind that existing
scaffolding. A Stevin/HTTP-MCP entry would need its own admission and
configuration mapping (the same lifecycle can then drive it); that mapping is
deliberately out of scope here.

## The adapter surface

```ts
prepare(record, signal, writer)   // engine-specific preparation; may record a terminal outcome
beforeLaunch(record, writer)      // final check; may refuse or tighten the grant
launch(record, writer)            // start and observe to the engine's boundary
inspect(record)                   // read the engine record without persisting (stop/reconcile decision)
observe(record, writer)           // read facts/progress and map the lifecycle state
requestStop(record)               // ask the engine to stop; never starts
confirmStop(record)               // bounded confirmation from the engine's own record
deliver(record, { force })        // publish the result; returns the delivery state
```

`transitions` (pure record edits for stopped/stopping/failed/unknown/delivery
failure) are supplied by the adapter so the lifecycle never constructs an
engine-specific record type generically.

## What stays engine-specific on purpose

- The ScienceFlow pilot still launches and observes in one call; the adapter's
  `launch` is that call. An MCP engine may return from `launch` earlier and use
  `observe` for progress. Delivery is not started by `launch` alone: the
  lifecycle publishes only when the latest persisted record is terminal, so an
  asynchronous engine keeps its result pending until a later terminal
  observation publishes it once.
- Research-line budgets, the parent deadline verdict and the serial
  one-active-child rule stay in the SF service and are passed to the adapter as
  callbacks. They are a ScienceDiscovery research-line policy, not engine
  mechanics.
- The persisted delivery payload remains `ScienceFlowLocalResearchDelivery`.
  The neutral lifecycle only reads `state` and `attempts`; the engine may add
  fields freely.
- `local-research.ts` still owns every SF scientific-contract decision
  (task identity, evaluator identity, comparison groups, best/selected result,
  continuation compatibility).

## Retained limitations

- No second engine is implemented. The Stevin/HTTP-MCP adapter remains a
  future, unexercised implementation of this interface, and the production
  service still uses ScienceFlow acceptance, configuration and record shapes
  around the shared lifecycle.
- The formal Runner execution-plan path is untouched; the local research pilot
  still does not acquire its sandbox guarantees and no code here claims one.
- Existing records, configuration names, tool names and HTTP routes are
  unchanged. No migration or rename was introduced for the abstraction.
- The operation record still includes SF control-plane fields (work directory,
  receipt path, grant, task binding). They are engine data inside a durable SD
  operation, not a claim that the shared lifecycle understands ScienceFlow.

## Tests

- `services/api/src/research/operation-lifecycle.test.ts` exercises the shared
  lifecycle with a fake engine: preparation-window stop, late conversation
  cancellation, launch error, unknown-without-a-record, failed-then-retried
  delivery, confirmed/unconfirmed stop, and reconcile-without-relaunch.
- `services/api/src/scienceflow/local-research-engine-adapter.test.ts` injects a
  fake non-SF adapter through the production service and covers a full run,
  cancellation before launch, stop and delivery retry.
