"""The admin app's PostgreSQL module only reads (kv#107).

audit_pg.py is read as source, never imported: every string it can hand to PostgreSQL —
the `_*_SQL` constants and the pieces `_condition_clauses`, `search` and `buckets` assemble
— must be free of a writing or DDL keyword, and every statement must run inside the
read-only connection. The real-PG test (test_admin_audit_pg.py) proves that connection
refuses an INSERT; this one proves nothing reaches PostgreSQL any other way.
"""

from __future__ import annotations

import ast
import re
from pathlib import Path

AUDIT_PG = Path(__file__).resolve().parents[2] / "src" / "wm_runtime_vault" / "admin" / "audit_pg.py"
# Word-bounded, so a column like deleted_version_count is not a hit.
WRITING = re.compile(r"\b(insert|update|delete|truncate|alter|create|drop|grant)\b", re.IGNORECASE)
SQL_NAME = re.compile(r"^_[A-Z_]+_SQL$")
READ_ONLY = "read_only_connection"


def _tree() -> ast.Module:
    return ast.parse(AUDIT_PG.read_text(encoding="utf-8"))


def _docstrings(tree: ast.Module) -> set[int]:
    owners = [tree] + [
        node
        for node in ast.walk(tree)
        if isinstance(node, (ast.ClassDef, ast.FunctionDef, ast.AsyncFunctionDef))
    ]
    return {
        id(owner.body[0].value)
        for owner in owners
        if owner.body
        and isinstance(owner.body[0], ast.Expr)
        and isinstance(owner.body[0].value, ast.Constant)
        and isinstance(owner.body[0].value.value, str)
    }


def _sql_constants(tree: ast.Module) -> dict[str, str]:
    return {
        node.targets[0].id: node.value.value
        for node in tree.body
        if isinstance(node, ast.Assign)
        and len(node.targets) == 1
        and isinstance(node.targets[0], ast.Name)
        and SQL_NAME.match(node.targets[0].id)
        and isinstance(node.value, ast.Constant)
        and isinstance(node.value.value, str)
    }


def test_no_string_in_the_module_writes_or_changes_schema() -> None:
    tree = _tree()
    docstrings = _docstrings(tree)
    strings = [
        node.value
        for node in ast.walk(tree)
        if isinstance(node, ast.Constant)
        and isinstance(node.value, str)
        and id(node) not in docstrings
    ]
    # Not vacuous: the column list, the clause pieces and the statements are all here.
    assert "deleted_version_count" in strings
    assert any("occurred_at >= %(since)s" in text for text in strings)
    hits = [(text, match.group(0)) for text in strings if (match := WRITING.search(text))]
    assert hits == []


def test_every_statement_is_a_select() -> None:
    constants = _sql_constants(_tree())
    assert {
        "_AUDIT_BUCKETS_SQL",
        "_AUDIT_PATH_SERIES_SQL",
        "_LATEST_EVENT_SQL",
        "_OVERVIEW_COUNTS_SQL",
        "_PROVENANCE_TOP_SQL",
        "_OWN_SECRET_WRITES_SQL",
        "_STATEMENT_TIMEOUT_SQL",
    } <= constants.keys()
    for name, text in constants.items():
        assert text.strip().lower().startswith(("select", "with")), name


def _is_read_only_with(node: ast.AST) -> str | None:
    """The `as` name of `async with self.read_only_connection() as <name>`, or None."""
    if not isinstance(node, ast.AsyncWith):
        return None
    for item in node.items:
        call = item.context_expr
        if (
            isinstance(call, ast.Call)
            and isinstance(call.func, ast.Attribute)
            and call.func.attr == READ_ONLY
            and isinstance(call.func.value, ast.Name)
            and call.func.value.id == "self"
            and isinstance(item.optional_vars, ast.Name)
        ):
            return item.optional_vars.id
    return None


def _sets_read_only(node: ast.AST) -> str | None:
    """The `<name>` of the statement `await <name>.set_read_only(True)`, or None."""
    if not (isinstance(node, ast.Expr) and isinstance(node.value, ast.Await)):
        return None
    call = node.value.value
    if (
        isinstance(call, ast.Call)
        and isinstance(call.func, ast.Attribute)
        and call.func.attr == "set_read_only"
        and isinstance(call.func.value, ast.Name)
        and len(call.args) == 1
        and isinstance(call.args[0], ast.Constant)
        and call.args[0].value is True
        and not call.keywords
    ):
        return call.func.value.id
    return None


def _executes(node: ast.AST, connections: frozenset[str]) -> list[tuple[int, bool]]:
    """(line, inside a read-only block on that very connection) for every `.execute(…)`.

    Read-only means inside `async with self.read_only_connection() as <name>`, or after
    `await <name>.set_read_only(True)` in the same statement list — where
    read_only_connection itself runs the transaction's first statement (kv#112).
    """
    name = _is_read_only_with(node)
    if name is not None:
        connections = connections | {name}
    found: list[tuple[int, bool]] = []
    if (
        isinstance(node, ast.Call)
        and isinstance(node.func, ast.Attribute)
        and node.func.attr == "execute"
    ):
        receiver = node.func.value
        found.append((node.lineno, isinstance(receiver, ast.Name) and receiver.id in connections))
    for _field, value in ast.iter_fields(node):
        scoped = connections
        for child in value if isinstance(value, list) else [value]:
            if isinstance(child, ast.AST):
                found.extend(_executes(child, scoped))
                read_only = _sets_read_only(child)
                if read_only is not None:
                    scoped = scoped | {read_only}
    return found


def _reader() -> ast.ClassDef:
    return next(
        node
        for node in _tree().body
        if isinstance(node, ast.ClassDef) and node.name == "AuditReader"
    )


def test_every_execute_runs_inside_the_read_only_connection() -> None:
    executes = _executes(_reader(), frozenset())
    # search, buckets (two), path_series (one), overview (three) and read_only_connection's
    # statement timeout (one): a refactor that drops one is noticed.
    assert len(executes) >= 8, executes
    assert [line for line, inside in executes if not inside] == []


def test_the_path_series_is_one_statement() -> None:
    # kv#115: every path's counts and latest_event_at come from one snapshot, so the activity
    # column and its "latest replicated" time can never disagree.
    method = next(
        node
        for node in _reader().body
        if isinstance(node, ast.AsyncFunctionDef) and node.name == "path_series"
    )
    assert len(_executes(method, frozenset())) == 1
