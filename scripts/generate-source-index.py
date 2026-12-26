#!/usr/bin/env python3
"""Deterministic Git-tree + Python AST source index generator for LangGraph 1.3.6.

Reads tracked blobs strictly from Git's object database at refs/tags/1.3.6 (never
os.walk()), extracts exact line counts, sorted directory paths, disjoint AST
symbol declarations and module-level re-exports, and writes or verifies
src/data/langgraph-1.3.6-source-index.json.
"""

from __future__ import annotations

import argparse
import ast
import json
import os
import subprocess
import sys
import tomllib
from pathlib import Path
from typing import Iterable

DEFAULT_REPO_URL = "https://github.com/langchain-ai/langgraph"
DEFAULT_TAG = "1.3.6"
DEFAULT_EXPECTED_COMMIT = "2d0dc8c66c5b11e74e58dbe7fa01a09b28158d26"


def discover_default_ref_repo(project_root: Path) -> Path:
    env_repo = os.environ.get("LANGGRAPH_REF_REPO")
    if env_repo:
        return Path(env_repo)
    for ancestor in project_root.parents:
        candidate = ancestor / "reference" / "langgraph"
        if (candidate / ".git").exists():
            return candidate
    return project_root.parent / "langgraph"

TRACKED_PACKAGES = (
    "libs/checkpoint",
    "libs/langgraph",
    "libs/prebuilt",
)


def is_overload_decorator(dec: ast.expr) -> bool:
    if isinstance(dec, ast.Name):
        return dec.id == "overload"
    if isinstance(dec, ast.Attribute):
        return dec.attr == "overload"
    return False


def has_overload(stmt: ast.FunctionDef | ast.AsyncFunctionDef) -> bool:
    return any(is_overload_decorator(dec) for dec in stmt.decorator_list)


def iter_control_flow_children(stmt: ast.stmt) -> Iterable[list[ast.stmt]]:
    """Yield nested statement suites for control-flow wrappers without crossing scopes."""
    if isinstance(stmt, ast.If):
        yield stmt.body
        yield stmt.orelse
    elif isinstance(stmt, (ast.With, ast.AsyncWith)):
        yield stmt.body
    elif isinstance(stmt, (ast.For, ast.AsyncFor, ast.While)):
        yield stmt.body
        yield stmt.orelse
    elif isinstance(stmt, ast.Try):
        yield stmt.body
        for handler in stmt.handlers:
            yield handler.body
        yield stmt.orelse
        yield stmt.finalbody
    elif hasattr(ast, "TryStar") and isinstance(stmt, ast.TryStar):  # pragma: no cover
        yield stmt.body
        for handler in stmt.handlers:
            yield handler.body
        yield stmt.orelse
        yield stmt.finalbody
    elif isinstance(stmt, ast.Match):
        for case in stmt.cases:
            yield case.body


def iter_module_or_class_control_flow(stmt: ast.stmt) -> Iterable[list[ast.stmt]]:
    """Yield suites for module-level and class-level If / Try / With blocks."""
    if isinstance(stmt, ast.If):
        yield stmt.body
        yield stmt.orelse
    elif isinstance(stmt, (ast.With, ast.AsyncWith)):
        yield stmt.body
    elif isinstance(stmt, ast.Try):
        yield stmt.body
        for handler in stmt.handlers:
            yield handler.body
        yield stmt.orelse
        yield stmt.finalbody
    elif hasattr(ast, "TryStar") and isinstance(stmt, ast.TryStar):  # pragma: no cover
        yield stmt.body
        for handler in stmt.handlers:
            yield handler.body
        yield stmt.orelse
        yield stmt.finalbody


def extract_target_names(target: ast.expr, *, allow_attr_on_name: bool) -> list[str]:
    names: list[str] = []
    if isinstance(target, ast.Name):
        names.append(target.id)
    elif isinstance(target, (ast.Tuple, ast.List)):
        for elt in target.elts:
            names.extend(extract_target_names(elt, allow_attr_on_name=allow_attr_on_name))
    elif isinstance(target, ast.Starred):
        names.extend(extract_target_names(target.value, allow_attr_on_name=allow_attr_on_name))
    elif (
        allow_attr_on_name
        and isinstance(target, ast.Attribute)
        and isinstance(target.value, ast.Name)
    ):
        names.append(f"{target.value.id}.{target.attr}")
    return names


def extract_python_symbols_and_reexports(
    raw_bytes: bytes,
) -> tuple[dict[str, int], dict[str, int]]:
    tree = ast.parse(raw_bytes)
    defs: dict[str, int] = {}
    soft_keys: set[str] = set()
    imports: dict[str, int] = {}

    def record_symbol(key: str, lineno: int, *, is_soft: bool = False) -> None:
        if not key:
            return
        if key not in defs:
            defs[key] = lineno
            if is_soft:
                soft_keys.add(key)
        elif key in soft_keys and not is_soft:
            defs[key] = lineno
            soft_keys.discard(key)

    def record_import(name: str, lineno: int) -> None:
        if name and name != "*" and name not in imports:
            imports[name] = lineno

    def walk_init_self_attrs(stmts: list[ast.stmt], class_qual: str) -> None:
        for sub in stmts:
            if isinstance(sub, ast.Assign):
                for tgt in sub.targets:
                    if (
                        isinstance(tgt, ast.Attribute)
                        and isinstance(tgt.value, ast.Name)
                        and tgt.value.id == "self"
                    ):
                        record_symbol(f"{class_qual}.{tgt.attr}", sub.lineno, is_soft=True)
            elif isinstance(sub, ast.AnnAssign):
                tgt = sub.target
                if (
                    isinstance(tgt, ast.Attribute)
                    and isinstance(tgt.value, ast.Name)
                    and tgt.value.id == "self"
                ):
                    record_symbol(f"{class_qual}.{tgt.attr}", sub.lineno, is_soft=True)
            else:
                for suite in iter_control_flow_children(sub):
                    walk_init_self_attrs(suite, class_qual)

    def walk_func_body(stmts: list[ast.stmt], func_qual: str | None) -> None:
        for sub in stmts:
            if isinstance(sub, (ast.FunctionDef, ast.AsyncFunctionDef)):
                soft = has_overload(sub)
                if func_qual:
                    record_symbol(f"{func_qual}.{sub.name}", sub.lineno, is_soft=soft)
                record_symbol(sub.name, sub.lineno, is_soft=soft)
                walk_func_body(sub.body, None)
            elif isinstance(sub, ast.ClassDef):
                nested_qual = f"{func_qual}.{sub.name}" if func_qual else sub.name
                if func_qual:
                    record_symbol(nested_qual, sub.lineno, is_soft=False)
                record_symbol(sub.name, sub.lineno, is_soft=False)
                walk_class_body(sub.body, nested_qual)
            else:
                for suite in iter_control_flow_children(sub):
                    walk_func_body(suite, func_qual)

    def walk_class_body(stmts: list[ast.stmt], class_qual: str) -> None:
        for stmt in stmts:
            if isinstance(stmt, (ast.FunctionDef, ast.AsyncFunctionDef)):
                soft = has_overload(stmt)
                method_qual = f"{class_qual}.{stmt.name}"
                record_symbol(method_qual, stmt.lineno, is_soft=soft)
                record_symbol(stmt.name, stmt.lineno, is_soft=soft)
                if stmt.name == "__init__":
                    walk_init_self_attrs(stmt.body, class_qual)
                walk_func_body(stmt.body, method_qual)
            elif isinstance(stmt, ast.ClassDef):
                nested_qual = f"{class_qual}.{stmt.name}"
                record_symbol(nested_qual, stmt.lineno, is_soft=False)
                record_symbol(stmt.name, stmt.lineno, is_soft=False)
                walk_class_body(stmt.body, nested_qual)
            elif isinstance(stmt, ast.Assign):
                for tgt in stmt.targets:
                    for attr_name in extract_target_names(tgt, allow_attr_on_name=False):
                        record_symbol(f"{class_qual}.{attr_name}", stmt.lineno)
            elif isinstance(stmt, ast.AnnAssign):
                for attr_name in extract_target_names(stmt.target, allow_attr_on_name=False):
                    record_symbol(f"{class_qual}.{attr_name}", stmt.lineno)
            elif hasattr(ast, "TypeAlias") and isinstance(stmt, ast.TypeAlias):
                alias_name = stmt.name.id
                record_symbol(f"{class_qual}.{alias_name}", stmt.lineno)
            else:
                for suite in iter_module_or_class_control_flow(stmt):
                    walk_class_body(suite, class_qual)

    def walk_module_stmts(stmts: list[ast.stmt]) -> None:
        for stmt in stmts:
            if isinstance(stmt, ast.ClassDef):
                record_symbol(stmt.name, stmt.lineno, is_soft=False)
                walk_class_body(stmt.body, stmt.name)
            elif isinstance(stmt, (ast.FunctionDef, ast.AsyncFunctionDef)):
                soft = has_overload(stmt)
                record_symbol(stmt.name, stmt.lineno, is_soft=soft)
                walk_func_body(stmt.body, stmt.name)
            elif isinstance(stmt, ast.Assign):
                for tgt in stmt.targets:
                    for name in extract_target_names(tgt, allow_attr_on_name=True):
                        record_symbol(name, stmt.lineno)
            elif isinstance(stmt, ast.AnnAssign):
                for name in extract_target_names(stmt.target, allow_attr_on_name=True):
                    record_symbol(name, stmt.lineno)
            elif hasattr(ast, "TypeAlias") and isinstance(stmt, ast.TypeAlias):
                record_symbol(stmt.name.id, stmt.lineno)
            elif isinstance(stmt, ast.Import):
                for alias in stmt.names:
                    bound = alias.asname or alias.name.split(".")[0]
                    record_import(bound, stmt.lineno)
            elif isinstance(stmt, ast.ImportFrom):
                for alias in stmt.names:
                    if alias.name == "*":
                        continue
                    bound = alias.asname or alias.name.split(".")[0]
                    record_import(bound, stmt.lineno)
            else:
                for suite in iter_module_or_class_control_flow(stmt):
                    walk_module_stmts(suite)

    walk_module_stmts(tree.body)

    sorted_symbols = {k: defs[k] for k in sorted(defs)}
    sorted_reexports = {k: imports[k] for k in sorted(imports) if k not in defs}
    return sorted_symbols, sorted_reexports


def verify_tag_commit(repo_dir: Path, tag: str, expected_commit: str) -> str:
    ref = f"refs/tags/{tag}"
    res = subprocess.run(
        ["git", "-C", str(repo_dir), "rev-list", "-n", "1", ref],
        capture_output=True,
        text=True,
        check=False,
    )
    if res.returncode != 0:
        raise RuntimeError(
            f"Failed to resolve {ref} in {repo_dir}: {res.stderr.strip()}"
        )
    actual_commit = res.stdout.strip()
    if expected_commit and actual_commit != expected_commit:
        raise RuntimeError(
            f"Tag {ref} resolved to {actual_commit}, expected {expected_commit}"
        )
    return actual_commit


def list_tracked_blobs(repo_dir: Path, tag: str) -> list[tuple[str, str]]:
    ref = f"refs/tags/{tag}"
    res = subprocess.run(
        ["git", "-C", str(repo_dir), "ls-tree", "-r", "-z", ref],
        capture_output=True,
        check=True,
    )
    entries: list[tuple[str, str]] = []
    for raw_entry in res.stdout.split(b"\x00"):
        if not raw_entry:
            continue
        meta_bytes, path_bytes = raw_entry.split(b"\t", 1)
        _mode, obj_type, sha = meta_bytes.decode("ascii").split(" ")
        if obj_type != "blob":
            continue
        file_path = path_bytes.decode("utf-8")
        entries.append((file_path, sha))
    entries.sort(key=lambda item: item[0])
    return entries


def read_blobs_batch(repo_dir: Path, entries: list[tuple[str, str]]) -> dict[str, bytes]:
    proc = subprocess.Popen(
        ["git", "-C", str(repo_dir), "cat-file", "--batch"],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
    )
    assert proc.stdin is not None and proc.stdout is not None

    blobs: dict[str, bytes] = {}
    try:
        request_payload = "".join(f"{sha}\n" for _, sha in entries).encode("ascii")
        proc.stdin.write(request_payload)
        proc.stdin.flush()
        proc.stdin.close()

        for file_path, expected_sha in entries:
            header_line = proc.stdout.readline()
            if not header_line:
                raise RuntimeError(f"Unexpected EOF reading blob header for {file_path}")
            header_parts = header_line.decode("ascii").strip().split(" ")
            if len(header_parts) != 3 or header_parts[1] != "blob":
                raise RuntimeError(f"Unexpected cat-file header for {file_path}: {header_parts}")
            actual_sha, _obj_type, size_str = header_parts
            if actual_sha != expected_sha:
                raise RuntimeError(
                    f"Blob SHA mismatch for {file_path}: got {actual_sha}, expected {expected_sha}"
                )
            size = int(size_str)
            data = proc.stdout.read(size)
            if len(data) != size:
                raise RuntimeError(
                    f"Short read for {file_path}: got {len(data)} bytes, expected {size}"
                )
            trailing = proc.stdout.read(1)
            if trailing != b"\n":
                raise RuntimeError(f"Missing trailing newline after blob {file_path}")
            blobs[file_path] = data
    finally:
        proc.wait()

    if proc.returncode != 0:
        raise RuntimeError(f"git cat-file --batch exited with code {proc.returncode}")
    return blobs


def build_manifest(repo_dir: Path, tag: str, expected_commit: str) -> dict[str, object]:
    if not repo_dir.exists():
        raise RuntimeError(f"Reference repository not found: {repo_dir}")
    if tag.startswith("v") or tag in ("main", "master"):
        raise RuntimeError(
            f"Invalid upstream tag {tag!r}: must use exact release tag (e.g. '1.3.6', never 'v1.3.6')"
        )

    commit = verify_tag_commit(repo_dir, tag, expected_commit)
    entries = list_tracked_blobs(repo_dir, tag)
    blobs = read_blobs_batch(repo_dir, entries)

    files: dict[str, int] = {}
    dir_set: set[str] = set()
    symbols: dict[str, dict[str, int]] = {}
    reexports: dict[str, dict[str, int]] = {}

    for file_path, _sha in entries:
        raw_bytes = blobs[file_path]
        line_count = len(raw_bytes.splitlines())
        files[file_path] = line_count

        parts = file_path.split("/")
        for idx in range(1, len(parts)):
            dir_set.add("/".join(parts[:idx]))

        if (
            file_path.startswith("libs/")
            and file_path.endswith(".py")
            and "/tests/" not in f"/{file_path}"
        ):
            file_symbols, file_reexports = extract_python_symbols_and_reexports(raw_bytes)
            if file_symbols:
                symbols[file_path] = file_symbols
            if file_reexports:
                reexports[file_path] = file_reexports

    packages: dict[str, str] = {}
    for pkg_dir in sorted(TRACKED_PACKAGES):
        pyproject_path = f"{pkg_dir}/pyproject.toml"
        if pyproject_path not in blobs:
            raise RuntimeError(f"Missing expected {pyproject_path} in {tag}")
        parsed_toml = tomllib.loads(blobs[pyproject_path].decode("utf-8"))
        version = parsed_toml.get("project", {}).get("version")
        if not isinstance(version, str) or not version:
            raise RuntimeError(f"Missing project.version in {pyproject_path}")
        packages[pkg_dir] = version

    return {
        "repo": DEFAULT_REPO_URL,
        "tag": tag,
        "commit": commit,
        "packages": packages,
        "files": {k: files[k] for k in sorted(files)},
        "directories": sorted(dir_set),
        "symbols": {k: symbols[k] for k in sorted(symbols)},
        "reexports": {k: reexports[k] for k in sorted(reexports)},
    }


def serialize_manifest(manifest: dict[str, object]) -> str:
    return json.dumps(manifest, indent=2, ensure_ascii=False) + "\n"


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    project_root = Path(__file__).resolve().parent.parent
    default_repo = discover_default_ref_repo(project_root)
    default_out = project_root / "src" / "data" / "langgraph-1.3.6-source-index.json"

    parser = argparse.ArgumentParser(
        description="Generate or verify the committed LangGraph 1.3.6 source index JSON manifest."
    )
    parser.add_argument(
        "--repo",
        type=Path,
        default=default_repo,
        help="Path to local LangGraph git clone (default: $LANGGRAPH_REF_REPO or ../langgraph)",
    )
    parser.add_argument(
        "--tag",
        default=DEFAULT_TAG,
        help=f"Upstream git tag to index (default: {DEFAULT_TAG})",
    )
    parser.add_argument(
        "--expected-commit",
        default=DEFAULT_EXPECTED_COMMIT,
        help=f"Expected commit SHA for --tag (default: {DEFAULT_EXPECTED_COMMIT})",
    )
    parser.add_argument(
        "--out",
        type=Path,
        default=default_out,
        help=f"Output JSON manifest path (default: {default_out})",
    )
    parser.add_argument(
        "--check",
        action="store_true",
        help="Verify that --out matches freshly generated output byte-for-byte without writing.",
    )
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    manifest = build_manifest(args.repo, args.tag, args.expected_commit)
    rendered = serialize_manifest(manifest)

    if args.check:
        if not args.out.exists():
            print(f"ERROR: Manifest file does not exist: {args.out}", file=sys.stderr)
            return 1
        existing = args.out.read_text(encoding="utf-8")
        if existing != rendered:
            print(
                f"ERROR: Manifest {args.out} is out of date with {args.repo} @ refs/tags/{args.tag}",
                file=sys.stderr,
            )
            return 1
        print(
            f"OK: {args.out} matches refs/tags/{args.tag} ({manifest['commit']}) byte-for-byte "
            f"({len(manifest['files'])} files, {len(manifest['directories'])} directories, "
            f"{len(manifest['symbols'])} symbol files, {len(manifest['reexports'])} reexport files)."
        )
        return 0

    args.out.parent.mkdir(parents=True, exist_ok=True)
    args.out.write_text(rendered, encoding="utf-8")
    print(
        f"Wrote {args.out} ({len(rendered):,} bytes: {len(manifest['files'])} files, "
        f"{len(manifest['directories'])} directories, {len(manifest['symbols'])} symbol files, "
        f"{len(manifest['reexports'])} reexport files)."
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
