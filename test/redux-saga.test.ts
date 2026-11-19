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
