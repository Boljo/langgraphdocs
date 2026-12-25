# Checkpointing and Persistence

`Pregel` layers durable state onto **The Super-Step Loop** by pairing super-step barrier snapshots (`Checkpoint` v4) with per-task intermediate write logs (`PendingWrite`). Coordinating `libs/langgraph/langgraph/pregel/_checkpoint.py` and `libs/checkpoint/langgraph/checkpoint/`, a `BaseCheckpointSaver` stores monotonic channel versions, causal parent links, and mid-step writes under `(thread_id, checkpoint_ns, checkpoint_id)` coordinates. This two-tier log supports thread continuation, `get_state` inspection, and `update_state` mutation without shared mutable memory.

## Conceptual Model

Persistence decouples mid-step task writes from super-step barrier snapshots across two `BaseCheckpointSaver` paths. During execution, `PregelRunner.commit` flushes per-task writes via `put_writes` (stored as `PendingWrite` entries against the active checkpoint ID), while `PregelLoop.after_tick` folds all writes via `apply_writes` and commits a new `Checkpoint` v4 snapshot via `put`.

```mermaid
flowchart LR
    Saver["BaseCheckpointSaver"] -->|"get_tuple()"| Hydrate["channels_from_checkpoint()"]
    Hydrate --> Run["PregelRunner Task Execution"]
    Run -->|"commit()"| Writes["put_writes() (PendingWrite)"]
    Writes --> Saver
    Run -->|"PregelLoop.after_tick()"| Snap["create_checkpoint() (v=4, uuid6)"]
    Snap -->|"put() (sync / async / exit)"| Saver
    API["get_state() / update_state()"] -->|"inspect or replay flat_writers"| Saver
```

## Core Mechanism

On loop entry, `PregelLoop` loads the target `CheckpointTuple` via `get_tuple` (or starts from `empty_checkpoint()` at `step=-2`) and hydrates live **Channels** through `channels_from_checkpoint`. Channels whose `checkpoint()` returns `MISSING`—such as `UntrackedValue`—are omitted from snapshots, and `PregelLoop.put_writes` strips `UntrackedValue` writes (including nested fields inside **Send and Command** `TASKS` packets) before calling the saver. New runs first persist a `source="input"` snapshot (`step=-1`), followed by a `source="loop"` snapshot (`step >= 0`) after each super-step barrier.

The `durability` parameter (`"async"`, `"sync"`, or `"exit"`) governs whether saver operations overlap with subsequent steps, block at step boundaries, or defer until loop exit. Outside an active run, `get_state` and `update_state` hydrate the stored `CheckpointTuple` to assemble a `StateSnapshot` or execute a node's compiled `flat_writers` (**Graph to Pregel Compilation**).

```python
from operator import add
from typing import Annotated, TypedDict
from langgraph.checkpoint.memory import InMemorySaver
from langgraph.graph import START, StateGraph

class State(TypedDict):
    log: Annotated[list[str], add]

saver = InMemorySaver()  # (1)!
graph = (
    StateGraph(State)
    .add_node("step_a", lambda s: {"log": ["a"]})
    .add_edge(START, "step_a")
    .compile(checkpointer=saver)  # (2)!
)

cfg = {"configurable": {"thread_id": "t-1"}}
graph.invoke({"log": ["init"]}, cfg, durability="sync")  # (3)!
snap = graph.get_state(cfg)
next_cfg = graph.update_state(cfg, {"log": ["manual"]}, as_node="step_a")  # (4)!
```

1. `InMemorySaver` (`libs/checkpoint/langgraph/checkpoint/memory/__init__.py`) implements `BaseCheckpointSaver` using `storage` (checkpoint envelopes and metadata), `blobs` (versioned channel payloads), and `writes` (`PendingWrite` logs).
2. When `LANGGRAPH_STRICT_MSGPACK=true`, `StateGraph.compile()` collects schema types via `libs/langgraph/langgraph/_internal/_serde.py::build_serde_allowlist` and binds them onto the saver via `apply_checkpointer_allowlist`.
3. `durability="sync"` blocks on `loop._put_checkpoint_fut` after each `after_tick()` barrier so every `Checkpoint` commits before the next step starts.
4. `update_state` delegates to `Pregel.bulk_update_state` (`libs/langgraph/langgraph/pregel/main.py`), running `nodes["step_a"].flat_writers` and persisting a `source="update"` checkpoint.

| Component / Mode | Backing Symbol | Runtime Semantics |
| :--- | :--- | :--- |
| `Checkpoint` (v4) | `Checkpoint` / `create_checkpoint` | Monotonic `uuid6` `id`, `channel_values`, `channel_versions`, `versions_seen`, and `updated_channels`, paired with `CheckpointMetadata` (`source`, `step`, `parents`). |
| `BaseCheckpointSaver` | `get_tuple` / `list` / `put` / `put_writes` | Storage contract plus monotonic `get_next_version`; `InMemorySaver` backs it with `storage`, `blobs`, and `writes` dictionaries. |
| `PendingWrite` | `WRITES_IDX_MAP` / `writes_sort_key` | Intermediate `(task_id, channel, value)` tuples indexed negatively for control writes and ordered by `(task_path, task_id, idx)`. |
| `durability="async"` | `PregelLoop._put_checkpoint` | Default mode; schedules `put_writes` and `put` on the background executor while the next super-step runs. |
| `durability="sync"` | `Pregel.stream` / `astream` | Waits on `_put_checkpoint_fut` at the end of every super-step before advancing to the next tick. |
| `durability="exit"` | `PregelLoop._suppress_interrupt` | Skips intermediate `put_writes` and `put`, flushing the final checkpoint and pending writes only on loop exit. |
| `JsonPlusSerializer` | `JsonPlusSerializer` | Default `SerializerProtocol` encoding typed `("msgpack", bytes)` tuples via `ormsgpack` extension hooks and `SAFE_MSGPACK_TYPES`. |
| `get_state` / `get_state_history` | `Pregel._prepare_state_snapshot` | Hydrates channels, runs `prepare_next_tasks`, overlays live `PendingWrite` outputs when unaddressed, and yields `StateSnapshot` records. |
| `update_state` / `bulk_update_state` | `Pregel.bulk_update_state` | Replays `nodes[as_node].flat_writers` (or `INPUT` / `END` / `"__copy__"` paths) to persist `source="update"`, `"input"`, or `"fork"` checkpoints. |

## Under the Hood

??? info "Under the hood: Causal save chaining and SNAPSHOT_BUMPS"
    In `libs/langgraph/langgraph/pregel/_loop.py`, `_put_checkpoint` computes `new_versions` (channels whose version advanced past `checkpoint_previous_versions`) and submits `_put_checkpoint_after_previous` to the loop executor. Even under `durability="async"`, each save awaits the prior `_put_checkpoint_fut` before calling `saver.put` / `aput`, enforcing strict parent-before-child causal ordering.

    `libs/langgraph/langgraph/pregel/_checkpoint.py::create_checkpoint` assigns a monotonic `uuid6(clock_seq=step)` ID (`libs/checkpoint/langgraph/checkpoint/base/id.py`) and calls `ch.checkpoint()` on versioned channels. When beta `DeltaChannel` cadences bump an unwritten channel's version to force a snapshot blob, `_mark_bumps_seen` advances subscribed nodes in `versions_seen` and logs the synthetic advance under `SNAPSHOT_BUMPS` (`libs/langgraph/langgraph/_internal/_constants.py`) so subscribers do not re-trigger.

    ```python
    # libs/langgraph/langgraph/pregel/_loop.py (AsyncPregelLoop)
    async def _put_checkpoint_after_previous(
        self, prev: asyncio.Task | None, delta_write_futs: Sequence[asyncio.Future],
        config: RunnableConfig, checkpoint: Checkpoint,
        metadata: CheckpointMetadata, new_versions: ChannelVersions,
    ) -> RunnableConfig:
        if delta_write_futs:
            await asyncio.gather(*delta_write_futs)
        if prev is not None:
            await prev  # (1)!
        await self._transcript_forks.aput(
            cast(BaseCheckpointSaver, self.checkpointer),
            config, checkpoint, metadata, new_versions,  # (2)!
        )
    ```

    1. Awaits the preceding super-step's checkpoint task so background `durability="async"` saves never land out of order.
    2. Persists the `Checkpoint` metadata envelope alongside only the newly incremented `new_versions` channel blobs.

??? info "Under the hood: JsonPlusSerializer and strict msgpack allowlists"
    Checkpointers encode values through `libs/checkpoint/langgraph/checkpoint/serde/base.py::SerializerProtocol` (`dumps_typed` / `loads_typed`). `JsonPlusSerializer` (`libs/checkpoint/langgraph/checkpoint/serde/jsonplus.py`) handles `None`, `bytes`, and `bytearray` natively and packs structured Python, Pydantic, dataclass, `Send`, and LangChain message objects into `"msgpack"` payloads using `ormsgpack.Ext` type codes (`0`–`8`).

    Setting `LANGGRAPH_STRICT_MSGPACK=true` activates `STRICT_MSGPACK_ENABLED` in `libs/checkpoint/langgraph/checkpoint/serde/_msgpack.py`, restricting `ormsgpack` extension unpacking to `SAFE_MSGPACK_TYPES` plus explicit schema types. At compile time, `libs/langgraph/langgraph/_internal/_serde.py::build_serde_allowlist` walks `state_schema`, `input_schema`, `output_schema`, `context_schema`, node/branch schemas, and channel types, and `apply_checkpointer_allowlist` calls `BaseCheckpointSaver.with_allowlist` to bind those `(module, name)` pairs onto a cloned serializer.

    ```python
    # libs/checkpoint/langgraph/checkpoint/serde/jsonplus.py (JsonPlusSerializer)
    def dumps_typed(self, obj: Any) -> tuple[str, bytes]:
        if obj is None:
            return "null", EMPTY_BYTES
        elif isinstance(obj, bytes):
            return "bytes", obj
        # ...
        else:
            try:
                return "msgpack", _msgpack_enc(obj)  # (1)!
            except ormsgpack.MsgpackEncodeError as exc:
                if self.pickle_fallback:
                    return "pickle", pickle.dumps(obj)
                raise exc
    ```

    1. Packs remaining values via `ormsgpack.packb(..., default=_msgpack_default)` `ormsgpack.Ext` hooks, returning a `(type_tag, payload_bytes)` tuple stored directly in saver `blobs` and `writes` tables.

??? info "Under the hood: StateSnapshot assembly and update_state writer replay"
    `libs/langgraph/langgraph/pregel/main.py::Pregel._prepare_state_snapshot` hydrates channels via `channels_from_checkpoint`, calls `prepare_next_tasks`, and unconditionally applies `NULL_TASK_ID` writes from `saved.pending_writes`. When `get_state` runs without an explicit `checkpoint_id` (`live=True`), it also overlays completed task outputs from `read_task_statuses` so `StateSnapshot.next` reflects only unfinished tasks; `checkpoint_id` queries and `get_state_history` (`live=False`) preserve start-of-step task state.

    `update_state` forwards to `bulk_update_state`, which resolves omitted `as_node` arguments via `_infer_as_node` after stripping `SNAPSHOT_BUMPS` through `versions_seen_without_bumps`. It then executes `self.nodes[as_node].flat_writers` against hydrated channels, folds channel updates (including **Send and Command** `TASKS` packets) via `apply_writes`, commits a `source="update"` checkpoint (`"fork"` for `"__copy__"`, `"input"` for `INPUT`), and forwards any raw `PUSH` writes to `put_writes`.

## Companion Internals

!!! abstract "Source-Level Reference"
    See [Checkpointing and Persistence — Internals](internals.md) for the symbol-to-file source map across `libs/checkpoint` and `libs/langgraph`, internal data structures (`Checkpoint`, `CheckpointTuple`, `InMemorySaver` tables, `WRITES_IDX_MAP`), and step-by-step execution traces for `_put_checkpoint`, `channels_from_checkpoint`, and `bulk_update_state`.
