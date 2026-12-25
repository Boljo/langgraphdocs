# State Schemas and Reducers — Internals

[← State Schemas and Reducers](index.md)

Schema reflection, `Annotated` reducer lowering, runtime `ManagedValue` resolution, state coercion mappers, and indexed message merging are implemented across `libs/langgraph/langgraph/graph/state.py`, `libs/langgraph/langgraph/graph/message.py`, `libs/langgraph/langgraph/channels/binop.py`, `libs/langgraph/langgraph/managed/`, and `libs/langgraph/langgraph/_internal/_fields.py`.

## Source Map

| Symbol | Location | Responsibility |
| :--- | :--- | :--- |
| `StateGraph._add_schema` | `libs/langgraph/langgraph/graph/state.py` | Reflects a schema type, enforces `allow_managed`, and merges field specs into `self.channels` and `self.managed`. |
| `_get_channels` / `_get_channel` | `libs/langgraph/langgraph/graph/state.py` | Resolves `get_type_hints(..., include_extras=True)` or `ROOT` fallback and lowers each field by strict precedence. |
| `_is_field_managed_value` / `_is_field_channel` / `_is_field_binop` | `libs/langgraph/langgraph/graph/state.py` | Inspects `typ.__metadata__` to classify `ManagedValue` subclasses, `BaseChannel` types or instances, and binary reducer callables. |
| `_pick_mapper` / `_coerce_state` | `libs/langgraph/langgraph/graph/state.py` | Binds `partial(_coerce_state, schema)` for Pydantic `BaseModel` and `dataclass` schemas, or `None` for `TypedDict` and `ROOT`. |
| `get_cached_annotated_keys` / `get_update_as_tuples` | `libs/langgraph/langgraph/_internal/_fields.py` | Caches MRO `__annotations__` keys in `ANNOTATED_KEYS_CACHE` and extracts `(key, value)` pairs from `BaseModel` or `dataclass` node outputs. |
| `get_field_default` | `libs/langgraph/langgraph/_internal/_fields.py` | Resolves `TypedDict` optionality, `dataclass` defaults or factories, and `Optional` unions for `_get_json_schema`. |
| `ManagedValue` / `is_managed_value` | `libs/langgraph/langgraph/managed/base.py` | Defines the `ManagedValue.get(scratchpad)` abstract contract and `TypeGuard` for `ManagedValueSpec` (`type[ManagedValue]`). |
| `IsLastStep` / `RemainingSteps` | `libs/langgraph/langgraph/managed/is_last_step.py` | `Annotated` aliases binding `IsLastStepManager` (`step == stop - 1`) and `RemainingStepsManager` (`stop - step`). |
| `MessagesState` / `add_messages` | `libs/langgraph/langgraph/graph/message.py` | Single-key `TypedDict` and ID-keyed message reducer performing coercion, UUID assignment, upserts, and `RemoveMessage` deletions. |
| `_add_messages_indexed` / `_apply_right_indexed` | `libs/langgraph/langgraph/graph/message.py` | Fast-path reducer attached via `_langgraph_indexed_reducer` that consumes the cached `(merged, index, obj_ids)` tuple from `_IndexedMessageCache`. |
| `BinaryOperatorAggregate` / `_IndexedMessageCache` | `libs/langgraph/langgraph/channels/binop.py` | Reducer channel and slot-backed `id -> index` cache (`take_working`, `store`, `fork`, `invalidate`) driving `_update_indexed`. |

## Data Structures, Types, and Invariants

`StateGraph` lowers Python schema annotations into `BaseChannel` instances (**Channels**) and scratchpad-computed specifications (`ManagedValueSpec`) during graph construction and node registration. `BinaryOperatorAggregate` pairs binary reducers with an optional `_IndexedMessageCache` whenever `_get_indexed_reducer(operator)` resolves a `_langgraph_indexed_reducer` hook (with `format=None`).

```python
# libs/langgraph/langgraph/graph/state.py (StateGraph._add_schema)
def _add_schema(self, schema: type[Any], /, allow_managed: bool = True) -> None:
    if schema not in self.schemas:
        _warn_invalid_state_schema(schema)
        channels, managed, type_hints = _get_channels(schema)  # (1)!
        if managed and not allow_managed:
            names = ", ".join(managed)
            schema_name = getattr(schema, "__name__", "")
            raise ValueError(  # (2)!
                f"Invalid managed channels detected in {schema_name}: {names}."
                " Managed channels are not permitted in Input/Output schema."
            )
        self.schemas[schema] = {**channels, **managed}
        for key, channel in channels.items():
            if key in self.channels:
                if self.channels[key] != channel:
                    if isinstance(channel, LastValue):  # (3)!
                        pass
                    else:
                        raise ValueError(
                            f"Channel '{key}' already exists with a different type"
                        )
            else:
                self.channels[key] = channel
        # ... merges managed into self.managed (raising ValueError on conflict)
```

1. `_get_channels(schema)` inspects `get_type_hints(schema, include_extras=True)` via `_get_channel` (skipping `__slots__`), or falls back to `{ROOT: _get_channel(ROOT, schema, allow_managed=False)}` when `__annotations__` is absent.
2. Rejects `ManagedValue` fields on distinct `input_schema` and `output_schema` types (`allow_managed=False`), whereas defaulting to the already-cached `state_schema` short-circuits at `if schema not in self.schemas:`.
3. Permits secondary schemas (`input_schema`, `output_schema`, or node `input_schema`) to redeclare an existing key as an unannotated `LastValue` without overwriting a registered reducer channel.

```python
class _IndexedMessageCache:
    __slots__ = (
        "tracked_list", "snapshot", "snapshot_shared",
        "index", "obj_ids", "index_shared",
    )  # (1)!
    # ...
    def take_working(
        self, current: Any
    ) -> tuple[list[Any], dict[str, int], set[int]] | None:
        if (
            self.index is None
            or self.obj_ids is None
            or current is not self.tracked_list  # (2)!
        ):
            return None
        try:
            if not (current == self.snapshot):  # (3)!
                return None
        except Exception:
            return None
        working = current.copy() if self.snapshot_shared else self.snapshot  # (4)!
        index = self.index.copy() if self.index_shared else self.index
        obj_ids = self.obj_ids.copy() if self.index_shared else self.obj_ids
        assert working is not None
        return working, index, obj_ids
```

1. Defined in `libs/langgraph/langgraph/channels/binop.py` with fixed `__slots__` and attached to `BinaryOperatorAggregate._idx` when `_get_indexed_reducer(operator)` resolves `_add_messages_indexed`.
2. Identity guard confirming `self.value` still points to `self.tracked_list` from the previous `store()` call.
3. Snapshot equality check invalidating cache reuse if external code mutated the channel's list in place.
4. Copy-on-write cloning triggered only after `BinaryOperatorAggregate.copy()` marks `snapshot_shared` and `index_shared` via `fork()`.

Five invariants govern schema lowering and indexed reduction:

- **Root-Channel Fallback (`ROOT = "__root__"`)**: Schemas without `__annotations__` (such as `list` or `Annotated[list[AnyMessage], add_messages]`) bind one `ROOT` (`"__root__"`) channel with `allow_managed=False`. Both `_pick_mapper` and `attach_node` (selecting `channels=ROOT` and `_get_root` when `output_keys == [ROOT]`) bypass dict unpacking so nodes read and return the root value directly.
- **Asymmetric Multi-Schema Merging**: `StateGraph._add_schema` allows secondary schemas to reuse an existing key via a `LastValue` fallback without clobbering a reducer registered by `state_schema`. Conflicting non-`LastValue` channels raise `ValueError`, with `BinaryOperatorAggregate.__eq__` comparing operators via `a is b` unless either `__name__` is `"<lambda>"`.
- **Binary Reducer Arity and Default Value**: `_is_field_binop` checks `typ.__metadata__[-1]`, raising `ValueError` if callable without two `POSITIONAL_ONLY` or `POSITIONAL_OR_KEYWORD` parameters. `BinaryOperatorAggregate.__init__` strips `Annotated`/`Required`/`NotRequired` wrappers, normalizes `Sequence`/`Set`/`Mapping` ABCs to `list`/`set`/`dict`, and initializes `self.value = typ()` (`MISSING` on failure).
- **Managed-Value Boundary Exclusion**: `StateGraph.__init__` passes `allow_managed=False` for `input_schema` and `output_schema` (short-circuiting via `self.schemas` when defaulted to `state_schema`). At compile time, `START`, `output_channels`, and `stream_channels` strip `is_managed_value` entries so step-computed values are never ingested or persisted.
- **Message ID Upserts, Deletions, and Overwrites**: `add_messages` and `_add_messages_indexed` coerce inputs via `_coerce_to_messages`, assign `uuid4` strings when `m.id is None`, and truncate prior history on `RemoveMessage(id=REMOVE_ALL_MESSAGES)`. Unknown `RemoveMessage(id=mid)` targets raise `ValueError`, while one `Overwrite` per step replaces the list and invalidates `_IndexedMessageCache` (`>= 2` concurrent `Overwrite` writes raise `InvalidUpdateError`).

## Execution Walkthrough and Call Graph

```mermaid
sequenceDiagram
    participant SG as "state.py"
    participant PA as "_algo.py"
    participant MV as "ManagedValue"
    participant FL as "_fields.py"
    participant BO as "BinaryOperatorAggregate"
    participant IC as "_IndexedMessageCache"
    participant AM as "message.py"

    SG->>SG: "_add_schema() -> _get_channels()"
    SG->>SG: "_pick_mapper() -> partial(_coerce_state)"
    PA->>MV: "_proc_input() -> get(scratchpad)"
    PA->>SG: "proc.mapper(val) -> _coerce_state()"
    SG->>FL: "_get_updates() -> get_update_as_tuples()"
    PA->>BO: "apply_writes() -> update(values)"
    BO->>IC: "take_working(self.value)"
    BO->>AM: "_add_messages_indexed(left, right, cached)"
    BO->>IC: "store(merged, index, obj_ids)"
```

1. **`StateGraph.__init__` and `StateGraph._add_schema`** (`libs/langgraph/langgraph/graph/state.py`): Registers `state_schema`, `input_schema` (`allow_managed=False`), and `output_schema` (`allow_managed=False`), while `add_node` registers any explicit or first-parameter-inferred node `input_schema`.
   `_get_channels` lowers fields by precedence (`_is_field_managed_value` -> `_is_field_channel` -> `_is_field_binop` -> `LastValue`) into `self.channels` and `self.managed`.
2. **`CompiledStateGraph.attach_node` and `_pick_mapper`** (`libs/langgraph/langgraph/graph/state.py`): Resolves `input_channels` from `self.builder.schemas[input_schema]` and caches `_pick_mapper(input_channels, input_schema)` in `self.schema_to_mapper`.
   `TypedDict` and `[ROOT]` schemas map to `None`, while Pydantic `BaseModel` and `dataclass` schemas attach `partial(_coerce_state, input_schema)` to `PregelNode.mapper`.
3. **`_proc_input` and `ManagedValue.get`** (`libs/langgraph/langgraph/pregel/_algo.py`, `libs/langgraph/langgraph/managed/is_last_step.py`): During task preparation in **The Super-Step Loop**, `_proc_input` reads available `BaseChannel` values and computes managed keys via `managed[chan].get(scratchpad)` before `proc.mapper` calls `schema(**val)`.
4. **`_get_updates` and `get_update_as_tuples`** (`libs/langgraph/langgraph/graph/state.py`, `libs/langgraph/langgraph/_internal/_fields.py`): On node completion, `_get_updates` filters returned dicts against `output_key_set` (whereas `attach_node` binds `_get_root` when `output_keys == [ROOT]`).
   For `BaseModel` or `dataclass` outputs matched via `get_cached_annotated_keys`, `get_update_as_tuples` extracts `(key, value)` writes while skipping unset `None` defaults on Pydantic models.
5. **`BinaryOperatorAggregate._update_indexed`** (`libs/langgraph/langgraph/channels/binop.py`): During `apply_writes`, any `BinaryOperatorAggregate` wrapping `add_messages` (`format=None`) routes `update()` to `_update_indexed`, unwrapping single-step `Overwrite` payloads via `_get_overwrite` and fetching `(working, index, obj_ids)` from `self._idx.take_working(self.value)`.
6. **`_add_messages_indexed` and `_apply_right_indexed`** (`libs/langgraph/langgraph/graph/message.py`): Coerces incoming messages, assigns missing UUIDs, and validates cache state via `_right_matches_index`.
   `_apply_right_indexed` applies upserts and appends in `O(|R|)` time (`O(1)` tail `pop()` for single last-message deletions; `O(|L| + |R|)` list rebuild on interior removals) before `self._idx.store` snapshots the result; duplicate IDs in `left` disable caching (`has_dups = True`).

??? info "Under the hood: Copy-on-write cache forking and object-identity guards in _IndexedMessageCache"
    When **The Super-Step Loop** clones channels via `BinaryOperatorAggregate.copy()` (for example during isolated `local_read(fresh=True)` reads), cloning the `id -> index` dictionary and `obj_ids` set on every copy would add `O(|L|)` overhead. Instead, `BinaryOperatorAggregate.copy()` calls `self._idx.fork(empty.value)` whenever `self.value is self._idx.tracked_list`, sharing `snapshot`, `index`, and `obj_ids` across both caches until an update occurs.

    ```python
    def fork(self, new_tracked_list: Any) -> "_IndexedMessageCache":
        forked = _IndexedMessageCache()
        if self.index is not None and self.obj_ids is not None:
            self.index_shared = True  # (1)!
            self.snapshot_shared = True
            forked.tracked_list = new_tracked_list
            forked.snapshot = self.snapshot
            forked.snapshot_shared = True
            forked.index = self.index
            forked.obj_ids = self.obj_ids
            forked.index_shared = True
        return forked
    ```

    1. Flags both the parent and forked `_IndexedMessageCache` instances as shared so `take_working()` executes `.copy()` lazily before `_apply_right_indexed` mutates `working`, `index`, or `obj_ids`.

    In `libs/langgraph/langgraph/graph/message.py::_right_matches_index`, `obj_ids` (`set[int]` of `id(m)` pointers in `merged`) guards against in-place ID mutation: if a node mutates an existing message's `.id` attribute and emits that same Python instance under a new ID (`id(m) in obj_ids` while `mid` is missing from `index`), `_right_matches_index` returns `False` so `_add_messages_indexed` rebuilds the index from `left`.

??? info "Under the hood: Pydantic BaseModel unset-default filtering and MRO annotation caching"
    Instantiating a partial Pydantic `BaseModel` inside a node sets omitted optional fields to `None`, which would overwrite untouched channels if emitted unconditionally. In `libs/langgraph/langgraph/_internal/_fields.py`, `get_update_as_tuples` checks `input.model_fields_set` and `type(input).model_fields` so `None` values are emitted only when explicitly provided or backed by a non-`None` schema default.

    ```python
    def get_update_as_tuples(input: Any, keys: Sequence[str]) -> list[tuple[str, Any]]:
        if isinstance(input, BaseModel):
            keep = input.model_fields_set  # (1)!
            defaults = {k: v.default for k, v in type(input).model_fields.items()}
        else:
            keep = None
            defaults = {}
        return [
            (k, value)
            for k in keys
            if (value := getattr(input, k, MISSING)) is not MISSING
            and (value is not None or defaults.get(k, MISSING) is not None or (keep is not None and k in keep))
        ]
    ```

    1. On `BaseModel` returns, omits `None` values when `FieldInfo.default` is `None` and `k not in input.model_fields_set`; for `dataclass` returns (`defaults = {}`), `defaults.get(k, MISSING)` returns `MISSING` (not `None`), so all present attributes—including `None`—are emitted.

    To classify non-dict state objects on every node output without repeated MRO reflection, `get_cached_annotated_keys` memoizes field names in `ANNOTATED_KEYS_CACHE` (`WeakKeyDictionary`). It traverses `reversed(obj.__mro__)`, reads `base.__dict__.get("__annotations__")` with a `getattr` fallback for Python 3.14+ lazy annotation descriptors, and ignores `types.GetSetDescriptorType` descriptors.

??? info "Under the hood: JSON Schema synthesis and _get_overwrite wire formats"
    `CompiledStateGraph.get_input_jsonschema` and `get_output_jsonschema` (`libs/langgraph/langgraph/graph/state.py::_get_json_schema`) branch on schema kind: `BaseModel` subclasses invoke `typ.model_json_schema()`, `TypedDict` types call `TypeAdapter(typ).json_schema()`, and `dataclass` or `ROOT` schemas synthesize a Pydantic model via `create_model` from each `BaseChannel.UpdateType` (using `root=(UpdateType, None)` for `ROOT`, or `field_definitions` with `get_field_default` excluding `ManagedValueSpec` entries for multi-field schemas). Within `_internal/_fields.py::get_field_default`, required (`...`) versus optional (`None` or field default) status is derived from `__optional_keys__`, `Required`/`NotRequired` qualifiers, `dataclasses.fields()` defaults or `default_factory()`, and PEP 604/`Union` `None` members while ignoring `ReadOnly` wrappers.

    During channel reduction, `libs/langgraph/langgraph/channels/binop.py::_get_overwrite` accepts three equivalent `Overwrite` forms so reducer-bypass updates survive JSON serialization boundaries that strip Python dataclasses: `Overwrite(value)` instances, single-key `{"__overwrite__": value}` dicts, and `{"type": "__overwrite__", "value": value}` dicts.
