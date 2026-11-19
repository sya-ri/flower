import { test } from "node:test";
import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { analyze } from "../src/index.ts";
import { createTypeScriptAdapter } from "../addons/typescript/src/index.ts";
import { reactRules } from "../addons/react/src/index.ts";
import { reduxSagaRules } from "../addons/redux-saga/src/index.ts";
import { sourceWorkspace } from "./helpers.ts";

test("redux-saga workers receive the actions dispatched with the types they take", async (t) => {
  const root = await sourceWorkspace({
    "actions.ts": `export const SAVE = "save";
export const LOAD = "load";
export function createAction(type, payload?) { return payload === undefined ? { type } : { type, payload }; }
export const actions = {
  save: (value, onDone) => createAction(SAVE, { value, onDone }),
  load: () => createAction(LOAD),
};`,
    "sagas.ts": `import { put, takeEvery, takeLatest, all } from "redux-saga/effects";
import { SAVE, LOAD, actions } from "./actions.ts";
export function* saveSaga({ payload: { onDone } }) { onDone(); yield put(actions.load()); }
export function* loadSaga(action) { yield action; }
export function* rootSaga() { yield all([takeEvery(SAVE, saveSaga), takeLatest([LOAD], loadSaga)]); }`,
    "panel.tsx": `import React from "react";
import { connect } from "react-redux";
import { actions } from "./actions.ts";
function finish() {}
function close() {}
const mapDispatchToProps = (dispatch) => ({
  save: (value) => dispatch(actions.save(value, finish)),
  saveAndClose: (value) => dispatch(actions.save(value, close)),
});
function Panel(props) { props.save(1); return null; }
export default connect(null, mapDispatchToProps)(Panel);`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, {
    adapters: [createTypeScriptAdapter([reactRules, reduxSagaRules], [".ts", ".tsx"])],
  });
  assert.deepEqual(
    snapshot.unresolved
      .filter((row) => row.reason === "dynamic-call")
      .map((row) => `${row.file}:${row.expression}`),
    [],
  );
  /** Labels of the nodes edges from a file reach with one evidence. */
  const reached = (file: string, evidence: string) =>
    snapshot.edges
      .filter((edge) => edge.file === file && edge.evidence === evidence)
      .map((edge) => snapshot.nodes.find((node) => node.id === edge.to)?.label)
      .sort();
  assert.deepEqual(reached("panel.tsx", "redux-saga-dispatched-action"), ["saveSaga", "saveSaga"]);
  assert.deepEqual(reached("sagas.ts", "redux-saga-dispatched-action"), ["loadSaga"]);
  assert.deepEqual(
    snapshot.edges
      .filter((edge) => edge.file === "sagas.ts" && edge.kind === "callback")
      .map((edge) => snapshot.nodes.find((node) => node.id === edge.to)?.label)
      .sort(),
    ["close", "finish"],
  );
});

test("sagas receive arguments passed by call, fork, registrations, and actions awaited with take", async (t) => {
  const root = await sourceWorkspace({
    "sagas.ts": `import { call, fork, take, takeEvery } from "redux-saga/effects";
function* helper(id: string, cb: () => void) { cb(); }
function* forked(cb: () => void) { cb(); }
function* extra(log: () => void, action: { payload: { done: () => void } }) { log(); action.payload.done(); }
function* other(cb: () => void) { cb(); }
function* facilitate(task: (cb: () => void) => unknown, cb: () => void) { yield call(task, cb); }
function audit() {}
export function* worker({ payload: { id, done } }: { type: "A"; payload: { id: string; done: () => void } }) {
  function* nested() { yield call(helper, id, done); }
  yield call(nested);
}
export function* watcher() {
  while (true) {
    const { payload } = yield take("B");
    yield fork(forked, payload.done);
  }
}
export function* escaping(done: () => void) { yield call(other, done); yield call(facilitate, other, done); }
export function* root() { yield takeEvery("A", worker); yield takeEvery("C", extra, audit); yield fork(watcher); }`,
    "view.ts": `declare const dispatch: (action: unknown) => void;
function finishA() {}
function finishB() {}
function finishC() {}
export function clickA() { dispatch({ type: "A", payload: { id: "1", done: finishA } }); }
export function clickB() { dispatch({ type: "B", payload: { done: finishB } }); }
export function clickC() { dispatch({ type: "C", payload: { done: finishC } }); }`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, {
    adapters: [createTypeScriptAdapter([reduxSagaRules])],
  });
  /** Labels of the functions that calls in one saga reach. */
  const reached = (label: string) => {
    const owner = snapshot.nodes.find((node) => node.label === label)!;
    return snapshot.edges
      .filter((edge) => edge.from === owner.id && edge.evidence === "typescript-source-value")
      .map((edge) => snapshot.nodes.find((node) => node.id === edge.to)!.label)
      .sort();
  };
  assert.deepEqual(reached("helper"), ["finishA"]);
  assert.deepEqual(reached("forked"), ["finishB"]);
  assert.deepEqual(reached("extra"), ["audit", "finishC"]);
  // A saga also handed to another function as a value may receive other arguments.
  assert.deepEqual(
    snapshot.unresolved
      .filter(
        (item) =>
          item.file === "sagas.ts" &&
          !["call", "fork", "take", "takeEvery"].includes(item.expression),
      )
      .map((item) => `${item.line}:${item.expression}`),
    ["5:cb"],
  );
});
