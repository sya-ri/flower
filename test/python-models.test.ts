import { resolve } from "node:path";
import { tmpdir } from "node:os";
import { pythonRules } from "./python-rules.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { sourceWorkspace } from "./helpers.ts";
import { analyze, trace } from "../src/index.ts";
import { pythonAdapter, createPythonAdapter } from "../addons/python/src/index.ts";

test("SQLModel tables, Annotated dependencies and settings defaults retain their source evidence", async (t) => {
  const root = await sourceWorkspace({
    "app/models.py":
      "from sqlmodel import SQLModel\nclass Base(SQLModel):\n    pass\nclass Record(Base, table=True):\n    id: str\nclass Plain(Unknown, table=True):\n    pass\n",
    "app/config.py":
      "from pydantic_settings import BaseSettings\nclass Settings(BaseSettings):\n    API_PREFIX: str = '/v2'\nsettings = Settings()\nraise RuntimeError('DO NOT EXECUTE')\n",
    "app/api.py":
      "from typing import Annotated\nfrom fastapi import FastAPI, APIRouter, Depends\nfrom sqlmodel import Session, select\nfrom .models import Record, Plain\nfrom .config import settings\ndef get_session():\n    return Session()\nSessionDep = Annotated[Session, Depends(get_session)]\napp = FastAPI()\nrouter = APIRouter(prefix='/records')\napp.include_router(router, prefix=settings.API_PREFIX)\n@router.get('/{id}')\ndef read_record(session: SessionDep, id: str):\n    return session.get(Record, id)\n@router.post('/')\ndef create_record(session: SessionDep):\n    item = Record.model_validate({})\n    session.add(item)\n    cache.get(Record, 'key')\n    return item\n",
  });
  t.after(async () => {
    assert.ok(root.startsWith(resolve(tmpdir())));
    await rm(root, { recursive: true, force: true });
  });
  const languageOnly = await analyze(root, { adapters: [pythonAdapter] });
  assert.ok(languageOnly.nodes.every((node) => node.kind !== "api" && node.kind !== "store"));
  const snapshot = await analyze(root, { adapters: [createPythonAdapter(pythonRules)] });
  const store = snapshot.nodes.find((node) => node.kind === "store")!;
  assert.equal(store.label, "record");
  assert.equal(store.file, "app/models.py");
  assert.equal(snapshot.nodes.filter((node) => node.kind === "store").length, 1);
  const api = snapshot.nodes.find((node) => node.label === "GET /v2/records/{id}")!;
  assert.ok(api);
  assert.ok(trace(snapshot, api.id, "down").nodes.has(store.id));
  assert.ok(
    snapshot.edges.some(
      (edge) =>
        edge.evidence === "fastapi-annotated-dependency" &&
        snapshot.nodes.find((node) => node.id === edge.to)?.label === "get_session",
    ),
  );
  const write = snapshot.edges.find((edge) => edge.to === store.id && edge.kind === "write")!;
  assert.equal(write.evidence, "sqlmodel-model-reference");
  assert.equal(write.confidence, "inferred");
  assert.equal(write.file, "app/api.py");
  assert.equal(
    snapshot.edges.filter((edge) => edge.evidence === "sqlmodel-model-reference").length,
    2,
  );
  assert.ok(snapshot.diagnostics.some((item) => item.code === "CONFIG_DEFAULT"));
  assert.ok(!snapshot.diagnostics.some((item) => item.code === "PYTHON_SYNTAX"));
});

test("SQLModel connects typed Session executions to tables through captured statement aliases", async (t) => {
  const root = await sourceWorkspace({
    "data.py": `from contextlib import asynccontextmanager
from typing import AsyncIterator
from sqlalchemy import update
from sqlmodel import SQLModel, delete, func, select
from sqlmodel.ext.asyncio.session import AsyncSession

class Entry(SQLModel, table=True):
    id: int

@asynccontextmanager
async def scope() -> AsyncIterator[AsyncSession]:
    yield AsyncSession()

async def read(session: AsyncSession):
    statement = select(Entry.id).where(Entry.id == 1).limit(1)
    await session.exec(statement)

async def aggregate(session: AsyncSession):
    await session.exec(select(func.max(Entry.id)))
    await session.exec(select(func.count()).select_from(select(Entry.id).subquery()))
    await session.exec(delete(Entry).where(Entry.id == 2))

async def write_with_scope():
    async with scope() as connection:
        await connection.execute(statement=update(Entry).values(id=2))

async def repeat():
    async with scope() as connection:
        await connection.exec(select(Entry))
    async with scope() as connection:
        query = select(Entry)
        await connection.exec(query)
        query = update(Entry).values(id=2)
        await connection.execute(query)
    await connection.exec(select(Entry))

async def opaque(session: AsyncSession, other, condition):
    query = select(Entry)
    if condition:
        query = other.query()
    query.where(Entry.id == 1)
    await session.exec(query)
    await other.exec(select(Entry))
`,
  });
  t.after(async () => {
    assert.ok(root.startsWith(resolve(tmpdir())));
    await rm(root, { recursive: true, force: true });
  });
  const snapshot = await analyze(root, { adapters: [createPythonAdapter(pythonRules)] });
  const executions = snapshot.edges.filter(
    (edge) => edge.evidence === "sqlmodel-statement-execution",
  );
  assert.deepEqual(
    executions
      .map((edge) => [snapshot.nodes.find((node) => node.id === edge.from)?.label, edge.kind])
      .sort(),
    [
      ["aggregate", "read"],
      ["aggregate", "read"],
      ["aggregate", "write"],
      ["read", "read"],
      ["repeat", "read"],
      ["repeat", "read"],
      ["repeat", "write"],
      ["write_with_scope", "write"],
    ],
  );
  assert.ok(
    executions.every(
      (edge) => snapshot.nodes.find((node) => node.id === edge.to)?.label === "entry",
    ),
  );
  const builder = snapshot.edges.filter(
    (edge) => edge.evidence === "sqlmodel.select constructs a SQLAlchemy Select statement",
  );
  const read = snapshot.nodes.find((node) => node.label === "read");
  assert.deepEqual(
    builder
      .filter((edge) => edge.from === read?.id)
      .map((edge) => snapshot.nodes.find((node) => node.id === edge.to)?.label)
      .sort(),
    ["sqlalchemy::Select.limit", "sqlalchemy::Select.where"],
  );
  assert.ok(builder.every((edge) => edge.kind === "library"));
  const opaque = snapshot.nodes.find((node) => node.label === "opaque");
  assert.ok(
    snapshot.unresolved.some(
      (call) => call.from === opaque?.id && call.expression === "query.where",
    ),
  );
  assert.ok(
    snapshot.unresolved.some(
      (call) => call.from === opaque?.id && call.expression === "session.exec",
    ),
  );
  assert.ok(
    snapshot.unresolved.some(
      (call) => call.from === opaque?.id && call.expression === "other.exec",
    ),
  );
  const repeat = snapshot.nodes.find((node) => node.label === "repeat");
  assert.equal(
    snapshot.unresolved.filter(
      (call) => call.from === repeat?.id && call.expression === "connection.exec",
    ).length,
    1,
  );
});

test("SQLModel reads type-only context annotations and retains delegated statement targets", async (t) => {
  const root = await sourceWorkspace({
    "providers.py": `from __future__ import annotations
from contextlib import asynccontextmanager
from sqlalchemy.ext.asyncio import AsyncSession as PlainSession
from typing import TYPE_CHECKING as CHECK_TYPES

if CHECK_TYPES:
    from collections.abc import AsyncIterator
    from sqlalchemy.ext.asyncio import AsyncSession as SessionInterface
    from sqlmodel.ext.asyncio.session import AsyncSession as ModelSession

@asynccontextmanager
async def managed() -> AsyncIterator[ModelSession]:
    from sqlmodel.ext.asyncio.session import AsyncSession
    async with AsyncSession() as active:
        yield active

@asynccontextmanager
async def delegated(provider) -> AsyncIterator[SessionInterface]:
    async with provider.open() as active:
        yield active

@asynccontextmanager
async def base_only() -> AsyncIterator[SessionInterface]:
    async with PlainSession() as active:
        yield active
`,
    "queries.py": `from sqlmodel import SQLModel, select
from providers import managed, delegated, base_only

class Item(SQLModel, table=True):
    id: int

async def read():
    async with managed() as session:
        await session.exec(select(Item))

async def read_delegated(provider):
    async with delegated(provider) as session:
        await session.exec(select(Item))

async def read_base():
    async with base_only() as session:
        await session.execute(select(Item))
        await session.exec(select(Item))
`,
  });
  t.after(async () => {
    assert.ok(root.startsWith(resolve(tmpdir())));
    await rm(root, { recursive: true, force: true });
  });
  const snapshot = await analyze(root, { adapters: [createPythonAdapter(pythonRules)] });
  const nodes = new Map(snapshot.nodes.map((node) => [node.id, node]));
  const operations = snapshot.edges
    .filter(
      (edge) =>
        edge.evidence === "sqlmodel-statement-execution" ||
        edge.evidence === "sqlmodel-delegated-statement-target",
    )
    .map((edge) => [nodes.get(edge.from)?.label, nodes.get(edge.to)?.label, edge.evidence]);
  assert.deepEqual(operations.sort(), [
    ["read", "item", "sqlmodel-statement-execution"],
    ["read_base", "item", "sqlmodel-statement-execution"],
    ["read_delegated", "item", "sqlmodel-delegated-statement-target"],
  ]);
  assert.deepEqual(
    snapshot.unresolved
      .filter((gap) => gap.expression === "session.exec")
      .map((gap) => nodes.get(gap.from)?.label),
    ["read_base"],
  );
});
