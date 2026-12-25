# Checkpointing and Persistence — Internals

[← Checkpointing and Persistence](index.md)

Durable checkpoint storage and super-step state hydration span `libs/checkpoint/langgraph/checkpoint/` (`base/`, `memory/`, `serde/`) and `libs/langgraph/langgraph/` (`pregel/_checkpoint.py`, `pregel/_loop.py`, `pregel/main.py`, `_internal/_serde.py`).

## Source Map

| Symbol | Location | Responsibility |
| :--- | :--- | :--- |
| `Checkpoint`, `CheckpointMetadata`, `CheckpointTuple`, `PendingWrite` | `libs/checkpoint/langgraph/checkpoint/base/__init__.py` | Typed persistence envelope, step lineage metadata (`source`, `step`, `parents`), and `(task_id, channel, value)` write tuples. |
| `BaseCheckpointSaver`, `WRITES_IDX_MAP`, `writes_sort_key` | `libs/checkpoint/langgraph/checkpoint/base/__init__.py` | Abstract saver interface (`get_tuple`, `list`, `put`, `put_writes`, `get_next_version`), reserved negative write slots, and `(task_path, task_id, idx)` sort key. |
| `uuid6` | `libs/checkpoint/langgraph/checkpoint/base/id.py` | Clock-ordered UUIDv6 generator with monotonic `_last_v6_timestamp` guard for lexicographically sortable checkpoint IDs. |
| `InMemorySaver` | `libs/checkpoint/langgraph/checkpoint/memory/__init__.py` | Reference in-memory saver partitioning thread state across `storage`, `writes`, and version-keyed `blobs` tables. |
| `SerializerProtocol`, `JsonPlusSerializer` | `libs/checkpoint/langgraph/checkpoint/serde/base.py`, `libs/checkpoint/langgraph/checkpoint/serde/jsonplus.py` | Typed `(type_tag, bytes)` wire protocol backed by `ormsgpack` extension codes (`EXT_*`) and `LC_REVIVER` legacy JSON revival. |
| `SAFE_MSGPACK_TYPES`, `STRICT_MSGPACK_ENABLED` | `libs/checkpoint/langgraph/checkpoint/serde/_msgpack.py` | Built-in safe `(module, class)` deserialization allowlist and `LANGGRAPH_STRICT_MSGPACK` enforcement flag. |
| `build_serde_allowlist`, `apply_checkpointer_allowlist` | `libs/langgraph/langgraph/_internal/_serde.py` | Schema-reflection helpers collecting Pydantic, dataclass, and `Enum` types at compile time and cloning savers via `with_allowlist`. |
| `create_checkpoint`, `channels_from_checkpoint`, `empty_checkpoint` | `libs/langgraph/langgraph/pregel/_checkpoint.py` | Format `v=4` snapshot construction (recording `SNAPSHOT_BUMPS` from `_internal/_constants.py`) and channel hydration. |
| `PregelLoop.put_writes`, `PregelLoop._put_checkpoint`, `_put_checkpoint_after_previous` | `libs/langgraph/langgraph/pregel/_loop.py` | Mid-step write persistence, `UntrackedValue` filtering, `durability` gating (`"sync"`, `"async"`, `"exit"`), and causal save chaining. |
| `Pregel.get_state`, `get_state_history`, `update_state`, `bulk_update_state` | `libs/langgraph/langgraph/pregel/main.py` | `StateSnapshot` assembly (`_prepare_state_snapshot`) and external thread mutation executing `PregelNode.flat_writers`. |

## Data Structures, Types, and Invariants

Persistence decouples barrier-committed super-step snapshots (`Checkpoint`) from mid-step task logs (`PendingWrite`) so partial task completions survive failures before `apply_writes` advances channel versions.

```python
PendingWrite = tuple[str, str, Any]
ChannelVersions = dict[str, str | int | float]
WRITES_IDX_MAP = {ERROR: -1, SCHEDULED: -2, INTERRUPT: -3, RESUME: -4}  # (1)!

class Checkpoint(TypedDict):
    v: int  # (2)!
    id: str
    ts: str
    channel_values: dict[str, Any]
    channel_versions: ChannelVersions
    versions_seen: dict[str, ChannelVersions]
    updated_channels: list[str] | None

class CheckpointTuple(NamedTuple):
    config: RunnableConfig
    checkpoint: Checkpoint
    metadata: CheckpointMetadata
    parent_config: RunnableConfig | None = None
    pending_writes: list[PendingWrite] | None = None

def writes_sort_key(
    task_path: str, task_id: str = "", idx: int = 0
) -> tuple[str, str, int]:
    return (task_path, task_id, idx)  # (3)!
```

1. Control markers map to fixed negative indices so retry, error, or suspension writes overwrite in place without colliding with `0..N` regular task writes.
2. `pregel/_checkpoint.py` sets `LATEST_VERSION = 4`; `Pregel._migrate_checkpoint` upgrades pre-v4 `pending_sends` fields onto the `TASKS` channel introduced in **Send and Command**.
3. Savers must return `CheckpointTuple.pending_writes` ordered by `(task_path, task_id, idx)` so replayed reductions match live `apply_writes` fold order from **The Super-Step Loop**.

`InMemorySaver` mirrors relational saver schemas by separating structural checkpoint metadata from version-addressed channel payloads:

```python
class InMemorySaver(
    BaseCheckpointSaver[str], AbstractContextManager, AbstractAsyncContextManager
):
    def put(
        self, config: RunnableConfig, checkpoint: Checkpoint,
        metadata: CheckpointMetadata, new_versions: ChannelVersions,
    ) -> RunnableConfig:
        c = checkpoint.copy()
        thread_id = config["configurable"]["thread_id"]
        checkpoint_ns = config["configurable"]["checkpoint_ns"]
        values: dict[str, Any] = c.pop("channel_values")  # (1)!
        # ...
        blobs = {
            (thread_id, checkpoint_ns, k, v): (
                self.serde.dumps_typed(values[k]) if k in values else ("empty", b"")
            )
            for k, v in new_versions.items()  # (2)!
        }
        saved = (
            self.serde.dumps_typed(c),
            self.serde.dumps_typed(get_checkpoint_metadata(config, metadata)),
            config["configurable"].get("checkpoint_id"),
        )
        self.blobs.update(blobs)
        self.storage[thread_id][checkpoint_ns][checkpoint["id"]] = saved  # (3)!
```

1. `c.pop("channel_values")` strips channel payloads before serializing `c`, keeping `storage[thread_id][checkpoint_ns][checkpoint_id]` restricted to versions, timestamps, and `versions_seen`.
2. `blobs` encodes `(thread_id, checkpoint_ns, channel, version)` entries solely for `new_versions`, storing `("empty", b"")` when an updated ephemeral channel cleared its value.
3. `put` returns the updated `RunnableConfig` addressing `checkpoint["id"]`, and `get_tuple` reconstructs `channel_values` by joining `checkpoint["channel_versions"]` against `self.blobs` via `_load_blobs` (skipping `"empty"` markers).

Across `BaseCheckpointSaver` implementations and `PregelLoop`, four runtime invariants govern snapshot and write-log consistency:

- **Monotonic `uuid6` Checkpoint IDs**: `create_checkpoint` assigns `uuid6(clock_seq=step)` (`empty_checkpoint` uses `clock_seq=-2`), placing the 60-bit 100-ns timestamp in the high bits and advancing `_last_v6_timestamp` on clock ties. Lexicographical sorting (`max(checkpoints.keys())`) therefore yields chronological head resolution within `(thread_id, checkpoint_ns)`.
- **Version-Gated Serialization and `MISSING` Exclusion**: `create_checkpoint` calls `ch.checkpoint()` only for keys in `channel_versions` and drops `MISSING` returns (such as **Channels** `UntrackedValue` or empty `EphemeralValue` instances). `PregelLoop.put_writes` strips direct `UntrackedValue` writes, and both `put_writes` and `_put_checkpoint` run `sanitize_untracked_values_in_send` on `TASKS` packets before serialization.
- **Idempotent `put_writes` Deduplication**: `InMemorySaver.put_writes` keys rows under `writes[(thread_id, checkpoint_ns, checkpoint_id)][(task_id, WRITES_IDX_MAP.get(c, idx))]`. Existing keys with non-negative indices (`>= 0`) are skipped so task retries or duplicate flushes cannot double-append regular writes, while negative control slots overwrite cleanly.
- **Causal Save Ordering Across Durability Modes**: `PregelLoop._put_checkpoint` chains each background save onto the previous `_put_checkpoint_fut` via `_put_checkpoint_after_previous`, guaranteeing parent checkpoints commit before child checkpoints even when `durability="async"` overlaps persistence with the next super-step.

## Execution Walkthrough and Call Graph

```mermaid
sequenceDiagram
    participant P as "Pregel (main.py)"
    participant L as "PregelLoop (_loop.py)"
    participant R as "PregelRunner (_runner.py)"
    participant CK as "_checkpoint.py"
    participant E as "BackgroundExecutor"
    participant S as "BaseCheckpointSaver"

    L->>S: "get_tuple(checkpoint_config)"
    L->>CK: "channels_from_checkpoint()"
    L->>L: "_first() -> _put_checkpoint()"
    P->>R: "tick(tasks)"
    R->>L: "commit() -> put_writes()"
    L->>E: "submit(put_writes, ...)"
    E->>S: "put_writes() [durability != 'exit']"
    P->>L: "after_tick() -> _put_checkpoint()"
    L->>CK: "create_checkpoint(checkpoint, ...)"
    L->>E: "submit(_put_checkpoint_after_previous)"
    E->>S: "put(config, checkpoint, ...)"
    P->>E: "fut.result() [durability == 'sync']"
```

1. **`SyncPregelLoop.__enter__` / `AsyncPregelLoop.__aenter__`** (`libs/langgraph/langgraph/pregel/_loop.py`): Calls `checkpointer.get_tuple(self.checkpoint_config)` (falling back to `empty_checkpoint()` with `metadata={"step": -2}` on an uninitialized `thread_id`) and hydrates live channel instances via `channels_from_checkpoint` (`pregel/_checkpoint.py`).
2. **`PregelLoop._first`** (`pregel/_loop.py`): Applies any `NULL_TASK_ID` pending writes, maps fresh graph input through `apply_writes`, and persists the baseline snapshot (`source="input"`, `step=-1` on a new thread) via `_put_checkpoint`.
3. **`PregelRunner.commit` -> `PregelLoop.put_writes`** (`libs/langgraph/langgraph/pregel/_runner.py`, `pregel/_loop.py`): Appends `(NO_WRITES, None)` or `(ERROR, ...)` to `task.writes`—or passes `[(INTERRUPT, ...)]` directly on `GraphInterrupt` without mutating `task.writes`—for `put_writes` to record in `checkpoint_pending_writes`. When `durability != "exit"`, `put_writes` submits `checkpointer.put_writes` (with `task_path_str(task.path)` when `put_writes_accepts_task_path` is true) against the active pre-step `checkpoint["id"]`.
4. **`PregelLoop.after_tick` -> `PregelLoop._put_checkpoint`** (`pregel/_loop.py`): Folds completed task writes via `apply_writes`, clears `checkpoint_pending_writes`, and calls `_put_checkpoint({"source": "loop"})`. `_put_checkpoint` builds the `v=4` dict via `create_checkpoint`, computes `get_new_channel_versions`, submits `_put_checkpoint_after_previous`, advances `checkpoint_config` to the new `checkpoint["id"]`, and increments `self.step`.
5. **`SyncPregelLoop._put_checkpoint_after_previous` / `AsyncPregelLoop._put_checkpoint_after_previous`** (`pregel/_loop.py`): Waits on any pending `delta_write_futs` and the prior `_put_checkpoint_fut` before invoking `saver.put` / `aput`, preventing out-of-order background commits under `durability="async"`.
6. **`Pregel.stream` / `Pregel.astream` & `PregelLoop._suppress_interrupt`** (`libs/langgraph/langgraph/pregel/main.py`, `pregel/_loop.py`): Under `durability="sync"`, the stream loop awaits `_put_checkpoint_fut` after every `after_tick()`; under `durability="async"` (default), ticks advance immediately while chained futures flush concurrently. Under `durability="exit"`, intermediate saves are skipped until `_suppress_interrupt` flushes `_put_checkpoint(self.checkpoint_metadata)` (`exiting = metadata is self.checkpoint_metadata`) and `_put_pending_writes()` on loop exit.
7. **`Pregel.get_state`, `get_state_history`, & `bulk_update_state`** (`pregel/main.py`): `get_state` calls `_prepare_state_snapshot` (`live=True` without `checkpoint_id`, overlaying `read_task_statuses` outputs so `StateSnapshot.next` lists only unfinished tasks), whereas `get_state_history` iterates `checkpointer.list` with `live=False`. `update_state` delegates to `bulk_update_state`, which resolves `as_node`, runs `self.nodes[as_node].flat_writers` (**Graph to Pregel Compilation**), folds writes into a `source="update"` checkpoint, and persists any raw `PUSH` writes via `put_writes`.

??? info "Under the hood: JsonPlusSerializer wire tags and strict msgpack allowlists"
    `JsonPlusSerializer` (`libs/checkpoint/langgraph/checkpoint/serde/jsonplus.py`) implements `SerializerProtocol` (`dumps_typed` / `loads_typed`) using `(type_tag, bytes)` pairs. Structured values serialize under `"msgpack"` via `ormsgpack.Ext` codes (`EXT_CONSTRUCTOR_SINGLE_ARG = 0` through `EXT_NUMPY_ARRAY = 6`, plus internal `EXT_DELTA_SNAPSHOT = 7` and `EXT_TRANSCRIPT_REF = 8`), while legacy `"json"` envelopes revive through `LC_REVIVER`.

    ```python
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
                    return "pickle", pickle.dumps(obj)  # (2)!
                raise exc
    ```

    1. `_msgpack_enc` calls `ormsgpack.packb(..., default=_msgpack_default)`, wrapping Pydantic models, dataclasses, `UUID`, `datetime`, `Enum`, and `Send` instances in typed `ormsgpack.Ext` frames.
    2. `"pickle"` fallback is disabled by default (`pickle_fallback=False`) so untrusted binary pickle streams cannot deserialize unless explicitly enabled.

    When `LANGGRAPH_STRICT_MSGPACK=true` sets `STRICT_MSGPACK_ENABLED` (`libs/checkpoint/langgraph/checkpoint/serde/_msgpack.py`), `_create_msgpack_ext_hook` restricts dynamic class imports to `SAFE_MSGPACK_TYPES` (and `SAFE_MSGPACK_METHODS`) plus explicit allowlist entries. During `StateGraph.compile()` and `Pregel._resolve_checkpointer`, `build_serde_allowlist` and `apply_checkpointer_allowlist` (`libs/langgraph/langgraph/_internal/_serde.py`) reflect all state, input, output, context, and branch schemas to register Pydantic, dataclass, and `Enum` types on a shallow checkpointer clone via `BaseCheckpointSaver.with_allowlist`; blocked types degrade safely to their raw unpacked payload (`tup[2]`).

??? info "Under the hood: Snapshot-only version bumps and SNAPSHOT_BUMPS recovery"
    Because `BaseCheckpointSaver.put` persists blobs only for channels present in `new_versions`, forcing a snapshot on an unmodified channel (used by beta `DeltaChannel` cadence or fork snapshots) requires `create_checkpoint` (`libs/langgraph/langgraph/pregel/_checkpoint.py`) to synthetically advance `channel_versions[k]` via `get_next_version`. Left unrecorded, that version bump would satisfy `channel_versions[ch] > versions_seen[node][ch]` and falsely re-trigger subscribed nodes on the next step.

    ```python
    if (
        get_next_version is not None
        and stored_versions is not None
        and channel_versions[k] == stored_versions.get(k)
    ):
        old = channel_versions[k]
        channel_versions[k] = get_next_version(old, None)  # (1)!
        bumped[k] = (old, channel_versions[k])
    values[k] = _DeltaSnapshot(ch.get())
    # ...
    versions_seen=_mark_bumps_seen(
        checkpoint["versions_seen"], bumped, trigger_to_nodes or {}  # (2)!
    )
    ```

    1. Bumps the unchanged channel version so `get_new_channel_versions` includes `k` in `new_versions` during `saver.put`.
    2. `_mark_bumps_seen` advances subscribed nodes in `versions_seen` and records `(advanced, read)` markers under `versions_seen[SNAPSHOT_BUMPS]` (`SNAPSHOT_BUMPS = "__snapshot_bumps__"` in `libs/langgraph/langgraph/_internal/_constants.py`), allowing `versions_seen_without_bumps` to restore true read versions inside `Pregel._infer_as_node`.

??? info "Under the hood: Task ID reuse and special targets in bulk_update_state"
    When `Pregel.bulk_update_state` (`libs/langgraph/langgraph/pregel/main.py`) mutates a checkpoint that already has `pending_writes`, `perform_superstep` first runs `prepare_next_tasks` to collect the deterministic `task.id` values scheduled for each node. Three reserved `as_node` targets bypass `PregelNode.flat_writers`: `INPUT` (`"__input__"`) maps raw graph inputs into a `source="input"` checkpoint, `END` (`"__end__"`) with `values=None` applies finished task writes and clears remaining scheduled tasks, and `"__copy__"` clones the checkpoint under `saved.parent_config` with `source="fork"` and empty `new_versions`.

    ```python
    writers = self.nodes[as_node].flat_writers  # (1)!
    if not writers:
        raise InvalidUpdateError(f"Node {as_node} has no writers")
    writes: deque[tuple[str, Any]] = deque()
    task = PregelTaskWrites((INTERRUPT, i), as_node, writes, [INTERRUPT])
    prepared_task_ids = node_to_task_ids.get(as_node, deque())
    task_id = provided_task_id or (
        prepared_task_ids.popleft()
        if prepared_task_ids
        else _update_task_id(checkpoint["id"], i)  # (2)!
    )
    ```

    1. Executes the target node's compiled `flat_writers` pipeline without running the node's main callable (`bound`), so outgoing static and conditional edges fire against the injected values.
    2. Reuses the `task_id` discovered by `prepare_next_tasks` (unless overridden by `StateUpdate.task_id`) so `get_state_history` binds the manual write to the scheduled task slot.
