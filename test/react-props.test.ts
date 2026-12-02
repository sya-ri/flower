import { test } from "node:test";
import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { resolve } from "node:path";
import { analyze, trace } from "../src/index.ts";
import { createTypeScriptAdapter } from "../addons/typescript/src/index.ts";
import { createNpmTypesAdapter } from "../addons/npm-types/src/index.ts";
import { reactRules } from "../addons/react/src/index.ts";
import { jsxRules, jsxExtensions } from "../addons/jsx/src/index.ts";
import { sourceWorkspace } from "./helpers.ts";

test("React callback props cross memo, ref wrappers, aliases, and nested component forwarding", async (t) => {
  const root = await sourceWorkspace({
    "main.tsx": `import{memo,forwardRef,useCallback,useState}from'react';function persist(){return 1}function Field({onChange:commit}){return <button onClick={()=>commit()}/>}const MemoField=memo(Field);const Wrapped=forwardRef(({onSave},ref)=><MemoField onChange={onSave}/>);function Setter({onChange}){return <button onClick={()=>onChange(1)}/>}export function Screen(){const save=useCallback(()=>persist(),[]);const [value,setValue]=useState(0);return <><Wrapped onSave={save}/><Setter onChange={setValue}/></>}`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, {
    adapters: [createTypeScriptAdapter([jsxRules, reactRules], jsxExtensions)],
  });
  const screen = snapshot.nodes.find((node) => node.label === "Screen")!;
  const path = trace(snapshot, screen.id, "down");
  assert.ok(snapshot.nodes.some((node) => node.label === "persist" && path.nodes.has(node.id)));
  assert.ok(
    snapshot.nodes.some(
      (node) =>
        node.properties?.libraryExport === "useState" &&
        node.properties.returnedFunction === true &&
        path.nodes.has(node.id),
    ),
  );
  assert.ok(snapshot.edges.some((edge) => edge.evidence === "react-wrapped-component"));
  assert.ok(
    snapshot.edges.some(
      (edge) => edge.evidence === "react-prop-callback" && edge.confidence === "inferred",
    ),
  );
  assert.ok(
    !snapshot.unresolved.some((item) => ["commit", "onChange", "onSave"].includes(item.expression)),
  );
});

test("prop defaults and explicit override order resolve while opaque spreads and mutable aliases remain unknown", async (t) => {
  const root = await sourceWorkspace({
    "main.tsx": `function save(){return 1}function Default({onSave=save}){onSave();return null}function Good({onSave}){onSave();return null}function Bad({onSave}){onSave();return null}function Mutable({onSave}){onSave();return null}export function Screen(opaque){let handler=save;return <><Default/><Good {...opaque} onSave={save}/><Bad onSave={save} {...opaque}/><Mutable onSave={handler}/></>}`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, {
    adapters: [createTypeScriptAdapter([jsxRules, reactRules], jsxExtensions)],
  });
  for (const label of ["Default", "Good"]) {
    const node = snapshot.nodes.find((node) => node.label === label)!;
    assert.ok(!snapshot.unresolved.some((item) => item.from === node.id), label);
  }
  for (const label of ["Bad", "Mutable"]) {
    const node = snapshot.nodes.find((node) => node.label === label)!;
    assert.ok(
      snapshot.unresolved.some((item) => item.from === node.id && item.expression === "onSave"),
      label,
    );
    assert.ok(
      !snapshot.edges.some(
        (edge) => edge.from === node.id && edge.evidence === "react-prop-callback",
      ),
    );
  }
});

test("destructured aliases, rest props, and reducer dispatch retain the actual application callback", async (t) => {
  const root = await sourceWorkspace({
    "main.tsx": `import{useReducer}from'react';function persist(){return 1}function reducer(state,action){persist();return state}function Leaf(props:{onSave:()=>void}){const {onSave:save}=props;save();return null}function Middle({label,...rest}){return <Leaf {...rest}/>}export function Screen(){const [state,dispatch]=useReducer(reducer,0);return <Middle label='one' onSave={dispatch}/>}`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, {
    adapters: [createTypeScriptAdapter([jsxRules, reactRules], jsxExtensions)],
  });
  const leaf = snapshot.nodes.find((node) => node.label === "Leaf")!;
  const bindings = snapshot.nodes.filter(
    (node) => node.properties?.callbackBinding === true && node.properties.callOwnerId === leaf.id,
  );
  assert.ok(bindings.length);
  const path = trace(
    snapshot,
    bindings.map((node) => node.id),
    "down",
  );
  assert.ok(snapshot.nodes.some((node) => node.label === "reducer" && path.nodes.has(node.id)));
  assert.ok(snapshot.nodes.some((node) => node.label === "persist" && path.nodes.has(node.id)));
  assert.ok(!snapshot.unresolved.some((item) => item.from === leaf.id));
});

test("React executable overlays replace generic gaps at hook and prop call sites", async (t) => {
  const root = await sourceWorkspace({
    "main.tsx": `import{useState,useCallback}from'react';function persist(){return 1}function Child({onSave}){return <button onClick={()=>onSave()}/>}export function Screen(){const [value,setValue]=useState(0);const save=useCallback(()=>persist(),[]);setValue(1);save();return <Child onSave={save}/>}`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, {
    adapters: [createTypeScriptAdapter([], jsxExtensions)],
    config: {
      addons: ["jsx", "react"].map((id) => ({
        id,
        command: [process.execPath, resolve(`addons/${id}/dist/cli.js`)],
        extensions: [".ts", ".tsx"],
      })),
    },
    allowAddons: true,
  });
  assert.equal(snapshot.unresolved.length, 0);
  const screen = snapshot.nodes.find((node) => node.label === "Screen")!;
  const path = trace(snapshot, screen.id, "down");
  assert.ok(snapshot.nodes.some((node) => node.label === "persist" && path.nodes.has(node.id)));
  assert.ok(snapshot.edges.some((edge) => edge.evidence === "react-returned-function"));
  assert.ok(snapshot.edges.some((edge) => edge.evidence === "react-prop-callback"));
});

test("shared components and memoized prop callbacks do not connect unrelated screen APIs", async (t) => {
  const root = await sourceWorkspace({
    "main.tsx": `import{useCallback}from'react';function apiA(){return 1}function apiB(){return 2}function Child({onSave}){const action=useCallback(onSave,[]);return <button onClick={()=>action()}/>}export function ScreenA(){const save=()=>apiA();return <Child onSave={save}/>}export function ScreenB(){const save=()=>apiB();return <Child onSave={save}/>}`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, {
    adapters: [createTypeScriptAdapter([jsxRules, reactRules], jsxExtensions)],
  });
  const a = snapshot.nodes.find((node) => node.label === "ScreenA")!;
  const b = snapshot.nodes.find((node) => node.label === "ScreenB")!;
  const apiA = snapshot.nodes.find((node) => node.label === "apiA")!;
  const apiB = snapshot.nodes.find((node) => node.label === "apiB")!;
  const downA = trace(snapshot, a.id, "down");
  const downB = trace(snapshot, b.id, "down");
  assert.ok(downA.nodes.has(apiA.id));
  assert.ok(!downA.nodes.has(apiB.id));
  assert.ok(downB.nodes.has(apiB.id));
  assert.ok(!downB.nodes.has(apiA.id));
  const up = trace(snapshot, apiA.id, "up");
  assert.ok(up.nodes.has(a.id));
  assert.ok(!up.nodes.has(b.id));
  assert.equal(snapshot.unresolved.length, 0);
});

test("nested action objects retain caller context through prop destructuring and ordered spreads", async (t) => {
  const root = await sourceWorkspace({
    "main.tsx": `function saveA(){fetch('/a')}function saveB(){fetch('/b')}const actionsA={save:saveA};const base={save:saveA};const actionsB={...base,save:saveB};function Editor({actions}){const{save}=actions;save();actions.save();return null}export function ScreenA(){return <Editor actions={actionsA}/>}export function ScreenB(){return <Editor actions={actionsB}/>}`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, {
    adapters: [createTypeScriptAdapter([jsxRules, reactRules], jsxExtensions)],
  });
  for (const name of ["A", "B"]) {
    const screen = snapshot.nodes.find((node) => node.label === `Screen${name}`)!;
    const path = trace(snapshot, screen.id, "down");
    assert.ok(
      snapshot.nodes.some((node) => node.label === `save${name}` && path.nodes.has(node.id)),
    );
    assert.ok(
      !snapshot.nodes.some(
        (node) => node.label === `save${name === "A" ? "B" : "A"}` && path.nodes.has(node.id),
      ),
    );
  }
  assert.ok(
    !snapshot.unresolved.some((item) => ["save", "actions.save"].includes(item.expression)),
  );
});

test("lazy component props resolve only through captured literal module exports", async (t) => {
  const root = await sourceWorkspace({
    "child.tsx": `export default function Child({onSave}){return <button onClick={()=>onSave()}/>}`,
    "main.tsx": `import{lazy}from'react';const Child=lazy(()=>import('./child.tsx'));function save(){}export function Screen(){return <Child onSave={save}/>}const Opaque=lazy(()=>import(moduleName));export function Unknown(){return <Opaque onSave={save}/>} `,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, {
    adapters: [createTypeScriptAdapter([jsxRules, reactRules], jsxExtensions)],
  });
  const screen = snapshot.nodes.find((node) => node.label === "Screen")!;
  assert.ok(
    snapshot.nodes.some(
      (node) => node.label === "save" && trace(snapshot, screen.id, "down").nodes.has(node.id),
    ),
  );
  assert.ok(!snapshot.unresolved.some((item) => item.expression === "onSave"));
  assert.ok(snapshot.unresolved.some((item) => item.expression === "ImportKeyword"));
});

test("source hooks and memoized action objects survive unrelated conditional prop spreads", async (t) => {
  const root = await sourceWorkspace({
    "main.tsx": `import{useMemo}from'react';function save(){}function useActions(){return{save}}function Child({actions,onChange}){actions.save();onChange();return null}export function Screen(flag){const{save:change}=useActions();const actions=useMemo(()=>useActions(),[]);return <Child actions={actions} onChange={change} {...(flag?{label:'one'}:{})}/>}`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, {
    adapters: [createTypeScriptAdapter([jsxRules, reactRules], jsxExtensions)],
  });
  assert.equal(snapshot.unresolved.length, 0);
  const screen = snapshot.nodes.find((node) => node.label === "Screen")!;
  assert.ok(
    snapshot.nodes.some(
      (node) => node.label === "save" && trace(snapshot, screen.id, "down").nodes.has(node.id),
    ),
  );
});

test("omitted optional props are references while unconditional missing callbacks remain unresolved", async (t) => {
  const root = await sourceWorkspace({
    "main.tsx": `function save(){}function Optional({onSave}:{onSave?:()=>void}){onSave?.();if(onSave)onSave();return null}function Required({onSave}){onSave();return null}export function ScreenA(flag){return <><Optional {...(flag?{onSave:save}:{})}/><Optional onSave={save}/></>}export function ScreenB(){return <><Optional/><Required/></>}`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, {
    adapters: [createTypeScriptAdapter([jsxRules, reactRules], jsxExtensions)],
  });
  const optional = snapshot.nodes.find((node) => node.label === "Optional")!;
  const required = snapshot.nodes.find((node) => node.label === "Required")!;
  assert.ok(!snapshot.unresolved.some((item) => item.from === optional.id));
  assert.ok(
    snapshot.unresolved.some((item) => item.from === required.id && item.expression === "onSave"),
  );
  assert.ok(
    snapshot.edges.every(
      (edge) =>
        !snapshot.nodes.find((node) => node.id === edge.to)?.properties?.valueAbsent ||
        edge.kind === "reference",
    ),
  );
  const screen = snapshot.nodes.find((node) => node.label === "ScreenB")!;
  assert.ok(
    !snapshot.nodes.some(
      (node) => node.label === "save" && trace(snapshot, screen.id, "down").nodes.has(node.id),
    ),
  );
});

test("conditional spreads preserve earlier callbacks and undefined invokes parameter defaults", async (t) => {
  const root = await sourceWorkspace({
    "main.tsx": `function saveA(){}function saveB(){}function defaultSave(){}function Child({onSave}){onSave();return null}function Default({onSave=defaultSave}){onSave?.();return null}function Nested({actions}){actions.save?.();return null}export function Screen(flag){const options={onSave:saveA,...(flag?{onSave:saveB}:{})};return <><Child onSave={saveA} {...(flag?{onSave:saveB}:{})}/><Child {...options}/></>}export function Defaults(){return <Default onSave={undefined}/>}export function Null(){return <Default onSave={null}/>}export function Replaced(){return <Nested actions={{save:saveA}} {...{actions:{}}}/>} `,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, {
    adapters: [createTypeScriptAdapter([jsxRules, reactRules], jsxExtensions)],
  });
  /**
   * Contextual traversal must preserve each screen's possible callback implementations.
   */
  const reachable = (screen: string, target: string) => {
    const entry = snapshot.nodes.find((node) => node.label === screen)!;
    return snapshot.nodes.some(
      (node) => node.label === target && trace(snapshot, entry.id, "down").nodes.has(node.id),
    );
  };
  assert.ok(reachable("Screen", "saveA"));
  assert.ok(reachable("Screen", "saveB"));
  assert.ok(reachable("Defaults", "defaultSave"));
  assert.ok(!reachable("Null", "defaultSave"));
  assert.ok(!reachable("Replaced", "saveA"));
  assert.equal(snapshot.unresolved.length, 0);
});

test("render props retain supplied arguments across function calls and component values", async (t) => {
  const root = await sourceWorkspace({
    "main.tsx": `function saveA(){}function saveB(){}function Leaf({onSave}){onSave();return null}function Render({render,onSave}){const View=render;return <><View onSave={onSave}/>{render({onSave})}</>}export function ScreenA(){return <Render render={props=><Leaf {...props}/>} onSave={saveA}/>}export function ScreenB(){return <Render render={props=><Leaf {...props}/>} onSave={saveB}/>}`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, {
    adapters: [createTypeScriptAdapter([jsxRules, reactRules], jsxExtensions)],
  });
  for (const suffix of ["A", "B"]) {
    const screen = snapshot.nodes.find((node) => node.label === `Screen${suffix}`)!;
    const path = trace(snapshot, screen.id, "down");
    assert.ok(
      snapshot.nodes.some((node) => node.label === `save${suffix}` && path.nodes.has(node.id)),
    );
  }
  assert.equal(snapshot.unresolved.length, 0);
});

test("source hooks consume JSX-supplied action objects without crossing screen contexts", async (t) => {
  const root = await sourceWorkspace({
    "main.tsx": `function saveA(){}function saveB(){}function useActions({actions}){actions.save()}function Shared({actions}){useActions({actions});return null}export function ScreenA(){return <Shared actions={{save:saveA}}/>}export function ScreenB(){return <Shared actions={{save:saveB}}/>}`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, {
    adapters: [createTypeScriptAdapter([jsxRules, reactRules], jsxExtensions)],
  });
  for (const suffix of ["A", "B"]) {
    const screen = snapshot.nodes.find((node) => node.label === `Screen${suffix}`)!;
    const path = trace(snapshot, screen.id, "down");
    assert.ok(
      snapshot.nodes.some((node) => node.label === `save${suffix}` && path.nodes.has(node.id)),
    );
    assert.ok(
      !snapshot.nodes.some(
        (node) => node.label === `save${suffix === "A" ? "B" : "A"}` && path.nodes.has(node.id),
      ),
    );
  }
  assert.equal(snapshot.unresolved.length, 0);
});

test("positional hook inputs retain JSX action objects and callback arguments", async (t) => {
  const root = await sourceWorkspace({
    "main.tsx": `function saveA(){}function saveB(){}function useActions(id,actions,complete){actions.save();complete?.()}function Shared({actions,onComplete}){useActions('one',actions,onComplete);return null}export function ScreenA(){return <Shared actions={{save:saveA}} onComplete={saveA}/>}export function ScreenB(){return <Shared actions={{save:saveB}} onComplete={saveB}/>} `,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, {
    adapters: [createTypeScriptAdapter([jsxRules, reactRules], jsxExtensions)],
  });
  for (const suffix of ["A", "B"]) {
    const screen = snapshot.nodes.find((node) => node.label === `Screen${suffix}`)!;
    const path = trace(snapshot, screen.id, "down");
    assert.ok(
      snapshot.nodes.some((node) => node.label === `save${suffix}` && path.nodes.has(node.id)),
    );
    assert.ok(
      !snapshot.nodes.some(
        (node) => node.label === `save${suffix === "A" ? "B" : "A"}` && path.nodes.has(node.id),
      ),
    );
  }
  assert.equal(snapshot.unresolved.length, 0);
});

test("lazy imports retain named mappings and captured rejection fallback components", async (t) => {
  const root = await sourceWorkspace({
    "child.tsx": `export default function Child({onSave}){onSave();return null}export function Named({onSave}){onSave();return null}`,
    "main.tsx": `import{lazy}from'react';function Fallback({onSave}){onSave();return null}const Child=lazy(()=>import('./child.tsx').catch(()=>({default:Fallback})));const Named=lazy(()=>import('./child.tsx').then(module=>({default:module.Named})));function save(){}export function Screen(){return <><Child onSave={save}/><Named onSave={save}/></>}`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, {
    adapters: [createTypeScriptAdapter([jsxRules, reactRules], jsxExtensions)],
  });
  const screen = snapshot.nodes.find((node) => node.label === "Screen")!;
  const path = trace(snapshot, screen.id, "down");
  for (const name of ["Child", "Named", "Fallback", "save"])
    assert.ok(
      snapshot.nodes.some((node) => node.label === name && path.nodes.has(node.id)),
      name,
    );
  assert.equal(snapshot.unresolved.length, 0);
});

test("Redux connectors stored in a const and destructured class props keep mapped implementations", async (t) => {
  const root = await sourceWorkspace({
    "component.tsx": `import { connect } from "react-redux";
function reset() {}
function clear() {}
function map(dispatch) { return { reset: () => dispatch(reset()), clear: () => dispatch(clear()) }; }
const connector = connect(null, map);
class Screen {
  componentDidMount() { const { reset } = this.props; reset(); }
  render() { this.props.clear(); return null; }
}
export const Connected = connector(Screen);
export function View() { return <Connected />; }
`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, {
    adapters: [createTypeScriptAdapter([reactRules], [".tsx"])],
  });
  assert.ok(snapshot.nodes.some((node) => node.label === "redux::Dispatch"));
  for (const label of ["reset", "clear"])
    assert.ok(
      snapshot.edges.some(
        (edge) =>
          edge.evidence === "react-hoc-prop" &&
          snapshot.nodes.some((node) => node.id === edge.to && node.label === label),
      ),
      label,
    );
  assert.ok(
    !snapshot.unresolved.some((row) =>
      ["dispatch", "reset", "this.props.clear"].includes(row.expression),
    ),
  );
});

test("route tables rendered through Route children forward router props to each listed page", async (t) => {
  const root = await sourceWorkspace({
    "routes.tsx": `import { Route, Switch } from "react-router-dom";
class Home { componentDidMount() { this.props.history.push("/home"); } render() { return null; } }
class Account { componentDidMount() { this.props.history.replace("/login"); } render() { return null; } }
const routes = [
  { path: "/", component: Home },
  { path: "/account", component: Account },
];
export function App() {
  return (
    <Switch>
      {routes.map((route) => {
        const { path, component: Page } = route;
        return <Route key={path} path={path}>{(props) => <Page {...props} />}</Route>;
      })}
    </Switch>
  );
}
`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, {
    adapters: [createTypeScriptAdapter([reactRules], [".tsx"])],
  });
  for (const label of ["@types/history::History.push", "@types/history::History.replace"])
    assert.ok(
      snapshot.nodes.some((node) => node.label === label),
      label,
    );
  assert.ok(!snapshot.unresolved.some((row) => row.expression.startsWith("this.props.history")));
});

test("source lazy wrappers forward route props to the default export they load", async (t) => {
  const root = await sourceWorkspace({
    "page.tsx": `export default class Page { componentDidMount() { this.props.history.push("/next"); } render() { return null; } }`,
    "routes.tsx": `import React from "react";
import { Route } from "react-router-dom";
function lazyPage(load) {
  return class Loaded extends React.Component {
    componentDidMount() { load().then((Component) => this.setState({ Component })); }
    render() { const { Component } = this.state; return Component ? <Component {...this.props} /> : null; }
  };
}
const Page = lazyPage(() => import("./page.tsx").then((module) => module.default));
const routes = [{ path: "/page", component: Page }];
export function App() {
  return routes.map((route) => {
    const { path, component: Screen } = route;
    return <Route key={path} path={path}>{(props) => <Screen {...props} />}</Route>;
  });
}
`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, {
    adapters: [createTypeScriptAdapter([reactRules], [".tsx"])],
  });
  assert.ok(snapshot.nodes.some((node) => node.label === "@types/history::History.push"));
  assert.ok(!snapshot.unresolved.some((row) => row.expression === "this.props.history.push"));
});

test("library lazy loaders forward route props to the default export they load", async (t) => {
  const root = await sourceWorkspace({
    "first.tsx": `export default class First { componentDidMount() { this.props.history.push("/a"); } render() { return null; } }`,
    "second.tsx": `export default class Second { componentDidMount() { this.props.history.replace("/b"); } render() { return null; } }`,
    "routes.tsx": `import { lazy } from "react";
import loadable from "@loadable/component";
import { Route } from "react-router-dom";
const First = lazy(() => import("./first.tsx"));
const Second = loadable(() => import("./second.tsx"), { fallback: null });
export function App() {
  return [<Route path="/a" component={First} />, <Route path="/b" component={Second} />];
}
`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, {
    adapters: [createTypeScriptAdapter([reactRules], [".tsx"])],
  });
  for (const label of ["@types/history::History.push", "@types/history::History.replace"])
    assert.ok(
      snapshot.nodes.some((node) => node.label === label),
      label,
    );
  assert.ok(!snapshot.unresolved.some((row) => row.expression.includes("history")));
});

test("source higher-order components forward wrapped props through composition and connect", async (t) => {
  const root = await sourceWorkspace({
    "functions.ts": `export const compose =
  (...fns) =>
  (value) =>
    [...fns].reverse().reduce((acc, fn) => fn(acc), value);
`,
    "prefix.tsx": `export default (Original) =>
  function WithPrefix(props) {
    return <Original {...props} prefix="/a" />;
  };
`,
    "router.tsx": `import { useHistory } from "react-router-dom";
export const withRouter = (Component) => {
  const Wrapper = (props) => {
    const history = useHistory();
    return <Component {...(props as any)} history={history} />;
  };
  return Wrapper;
};
`,
    "guard.tsx": `import React from "react";
import { connect } from "react-redux";
import prefix from "./prefix.tsx";
function leave() { return { type: "leave" }; }
export default function guard(Protected) {
  class Guard extends React.Component {
    render() { return <Protected {...this.props} />; }
  }
  return connect(null, (dispatch) => ({ leave: () => dispatch(leave()) }))(prefix(Guard));
}
`,
    "errors.tsx": `import React from "react";
import { connect } from "react-redux";
const actions = (action) => (dispatch) => ({ clear: () => dispatch(action()) });
export default function errors(Wrapped, selector, action) {
  class Errors extends React.Component {
    render() { return <Wrapped {...this.props} />; }
  }
  return connect(selector, actions(action))(Errors);
}
`,
    "hoc.ts": `import { compose } from "./functions.ts";
import guard from "./guard.tsx";
import { withRouter } from "./router.tsx";
export const Frame = compose(guard, withRouter);
`,
    "page.tsx": `import React from "react";
import { Frame } from "./hoc.ts";
import errors from "./errors.tsx";
function reset() { return { type: "reset" }; }
class Page extends React.Component {
  componentDidMount() { this.props.history.push("/other"); this.props.leave(); }
  render() { const { clear } = this.props; clear(); return null; }
}
const Handled = errors(Page, () => ({}), reset);
export default Frame(Handled);
`,
    "other.tsx": `import React from "react";
import { connect } from "react-redux";
import { withRouter } from "./router.tsx";
import errors from "./errors.tsx";
function boundary(Inner) {
  return class Boundary extends React.Component {
    render() { return <Inner {...this.props} />; }
  };
}
class Other extends React.Component {
  componentDidMount() { this.props.history.replace("/other"); this.props.done(); }
  render() { return null; }
}
const connected = connect(null, (dispatch) => ({ done: () => dispatch({ type: "done" }) }))(Other);
const routed = withRouter(connected);
const handled = errors(routed, () => ({}), () => ({ type: "reset" }));
export default boundary(handled);
`,
    "routes.tsx": `import { Route } from "react-router-dom";
import Page from "./page.tsx";
import Other from "./other.tsx";
export function App() {
  return [<Route path="/page" component={Page} />, <Route path="/other" component={Other} />];
}
`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, {
    adapters: [createTypeScriptAdapter([reactRules], [".ts", ".tsx"])],
  });
  assert.ok(snapshot.nodes.some((node) => node.label === "@types/history::History.push"));
  for (const label of ["leave", "clear", "done"])
    assert.ok(
      snapshot.edges.some(
        (edge) =>
          edge.evidence === "react-hoc-prop" &&
          snapshot.nodes.some((node) => node.id === edge.to && node.label === label),
      ),
      label,
    );
  assert.deepEqual(
    snapshot.unresolved
      .filter((row) => ["page.tsx", "other.tsx"].includes(row.file))
      .map((row) => row.expression),
    [],
  );
});

test("JSX props pass through connected and forwarding wrappers to the callers of each component", async (t) => {
  const root = await sourceWorkspace({
    "child.tsx": `import React from "react";
import { connect } from "react-redux";
class Child extends React.Component {
  render() { const { make } = this.props; this.props.direct(); return make(true); }
}
export default connect((state) => ({ value: state.value }), (dispatch) => ({ save: () => dispatch({ type: "save" }) }))(Child);
`,
    "parent.tsx": `import React from "react";
import { connect } from "react-redux";
import Child from "./child.tsx";
class Parent extends React.Component {
  render() { const { make } = this.props; return <Child make={make} direct={this.props.direct} />; }
}
export default connect(null, {})(Parent);
`,
    "labelled.tsx": `import React from "react";
import { connect } from "react-redux";
export default function labelled(Inner) {
  function Labelled(props) { return <Inner {...props} format={(text) => text.trim()} />; }
  return connect(null, null)(Labelled);
}
`,
    "cards.tsx": `import React from "react";
import labelled from "./labelled.tsx";
class First extends React.Component { render() { this.props.format(" a "); this.props.onOpen(); return null; } }
class Second extends React.Component { render() { this.props.onOpen(); return null; } }
export const LabelledFirst = labelled(First);
export const LabelledSecond = labelled(Second);
`,
    "page.tsx": `import React from "react";
import Parent from "./parent.tsx";
import { LabelledFirst, LabelledSecond } from "./cards.tsx";
function make(flag) { return flag; }
function direct() {}
function openFirst() {}
function openSecond() {}
export function Page() {
  return [
    <Parent make={make} direct={direct} />,
    <LabelledFirst onOpen={openFirst} />,
    <LabelledSecond onOpen={openSecond} />,
  ];
}
export class Screen extends React.Component {
  build = (flag) => flag;
  finish() {}
  render() { return <Parent make={this.build} direct={this.finish} />; }
}
`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, {
    adapters: [createTypeScriptAdapter([reactRules], [".tsx"])],
  });
  assert.deepEqual(
    snapshot.unresolved
      .filter((row) => ["child.tsx", "cards.tsx"].includes(row.file))
      .map((row) => row.expression),
    [],
  );
  /**
   * Labels of the implementations a call in a file reaches through injected props.
   */
  const reached = (file: string, line: number) =>
    snapshot.edges
      .filter(
        (edge) => edge.evidence === "react-hoc-prop" && edge.file === file && edge.line === line,
      )
      .map((edge) => snapshot.nodes.find((node) => node.id === edge.to)?.label)
      .sort();
  assert.deepEqual(reached("child.tsx", 4), ["build", "direct", "finish", "make"]);
  assert.deepEqual(reached("cards.tsx", 3), ["callback", "openFirst"]);
  assert.deepEqual(reached("cards.tsx", 4), ["openSecond"]);
});

test("connected memo components receive mapped props and pass dispatch to action factories", async (t) => {
  const root = await sourceWorkspace({
    "actions.ts": `export const actions = (dispatch) => ({ search: (query) => dispatch({ type: "search", query }) });`,
    "panel.tsx": `import React from "react";
import { connect } from "react-redux";
import { withRouter } from "react-router-dom";
import { actions } from "./actions.ts";
const Panel = React.memo((props) => { props.search(1); return null; }, (left, right) => left === right);
export default withRouter(connect(null, (dispatch) => ({ ...actions(dispatch) }))(Panel));
`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, {
    adapters: [createTypeScriptAdapter([reactRules], [".ts", ".tsx"])],
  });
  assert.deepEqual(
    snapshot.unresolved.map((row) => `${row.file}:${row.expression}`),
    [],
  );
  assert.ok(
    snapshot.edges.some(
      (edge) =>
        edge.file === "actions.ts" &&
        snapshot.nodes.some((node) => node.id === edge.to && node.label === "redux::Dispatch"),
    ),
  );
});

test("props destructured through nested patterns of this reach the values callers and routers supply", async (t) => {
  const root = await sourceWorkspace({
    "child.tsx": `import React from "react";
import { connect } from "react-redux";
class Child extends React.Component {
  go() { const { history, done } = this.props; history.push("/next"); done(); }
  render() { return null; }
}
export default connect(null, null)(Child);
`,
    "page.tsx": `import React from "react";
import { withRouter } from "react-router-dom";
import Child from "./child.tsx";
class Page extends React.Component {
  finish = () => {};
  tiles = () => {
    const { props: { history }, finish } = this;
    return <Child history={history} done={finish} />;
  };
  render() { const { props: { history } } = this; history.replace("/"); return this.tiles(); }
}
export default withRouter(Page);
`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, {
    adapters: [createTypeScriptAdapter([reactRules], [".tsx"])],
  });
  assert.deepEqual(
    snapshot.unresolved.map((row) => `${row.file}:${row.expression}`),
    [],
  );
  const labels = snapshot.edges
    .filter((edge) => edge.evidence === "react-hoc-prop")
    .map((edge) => `${edge.file}:${snapshot.nodes.find((node) => node.id === edge.to)?.label}`)
    .sort();
  assert.deepEqual(labels, [
    "child.tsx:@types/history::History.push",
    "child.tsx:finish",
    "page.tsx:@types/history::History.replace",
  ]);
});

test("functions supplied through connect receive the arguments of calls made through props", async (t) => {
  const root = await sourceWorkspace({
    "panel.tsx": `import React from "react";
import { connect } from "react-redux";
function finish() {}
const mapDispatchToProps = (dispatch) => ({
  save: (value, onDone) => { dispatch({ type: "save", value }); onDone(); },
});
class Panel extends React.Component { render() { this.props.save(1, finish); return null; } }
export default connect(null, mapDispatchToProps)(Panel);
`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, {
    adapters: [createTypeScriptAdapter([reactRules], [".tsx"])],
  });
  assert.deepEqual(
    snapshot.unresolved.map((row) => `${row.line}:${row.expression}`),
    [],
  );
  const finish = snapshot.nodes.find((node) => node.label === "finish")!;
  assert.ok(snapshot.edges.some((edge) => edge.line === 5 && edge.to === finish.id));
});

test("omitted callback props fall back to the defaults their component supplies", async (t) => {
  const root = await sourceWorkspace({
    "main.tsx": [
      "function core(){return 1}",
      "function custom(){return 2}",
      "function List({make}:{make?:()=>number}){const build=make??core;return <button onClick={()=>build()}/>}",
      "function Row({check}:{check?:()=>boolean}){return <button onClick={()=>(check||(()=>true))()}/>}",
      "export function Screen(){return <><List/><List make={custom}/><Row/></>}",
    ].join("\n"),
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, {
    adapters: [createTypeScriptAdapter([jsxRules, reactRules], jsxExtensions)],
  });
  assert.deepEqual(
    snapshot.unresolved.map((item) => `${item.line}:${item.expression}`),
    [],
  );
  const called = snapshot.edges
    .filter((edge) => edge.line === 3 && edge.kind === "callback")
    .map((edge) => snapshot.nodes.find((node) => node.id === edge.to)!.label);
  assert.ok(
    ["core", "custom"].every((name) => called.includes(name)),
    called.join(", "),
  );
});

test("function children and props forwarded into hooks keep the callbacks JSX usages supply", async (t) => {
  const root = await sourceWorkspace({
    "package.json": JSON.stringify({ name: "app", dependencies: { react: "19.0.0" } }),
    "node_modules/react/package.json": JSON.stringify({
      name: "react",
      version: "19.0.0",
      types: "index.d.ts",
    }),
    "node_modules/react/index.d.ts":
      "export declare function useRef<T>(value:T):{current:T};export declare function useCallback<T>(callback:T,deps:unknown[]):T;",
    "hook.tsx":
      "import {useRef,useCallback} from 'react';export const useLatest=({onChange}:{onChange:(value:number)=>void})=>{const latest=useRef(onChange);latest.current=onChange;return useCallback((value:number)=>latest.current(value),[])};",
    "main.tsx": [
      "import {useLatest} from './hook.tsx';",
      "function save(value:number){}",
      "function Field({onChange}:{onChange:(value:number)=>void}){const change=useLatest({onChange});return <button onClick={()=>change(1)}/>}",
      "function List({children}:{children?:(item:{onChange:(value:number)=>void})=>unknown}){return <div>{children?.({onChange:(value)=>save(value)})}</div>}",
      "export function Screen(){return <><List>{({onChange})=><Field onChange={onChange}/>}</List><List/></>}",
    ].join("\n"),
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, {
    adapters: [createNpmTypesAdapter(["react"], undefined, [jsxRules, reactRules])],
  });
  // The second List omits its children, which does not hide the first usage's render function.
  assert.deepEqual(
    snapshot.unresolved.map((item) => `${item.file}:${item.expression}`),
    [],
  );
  const save = snapshot.nodes.find((node) => node.label === "save")!;
  assert.ok(snapshot.edges.some((edge) => edge.to === save.id && edge.file === "main.tsx"));
});

test("guarded prop spreads keep earlier props unless their object may supply the same prop", async (t) => {
  const root = await sourceWorkspace({
    "step.tsx":
      "export const Step = (props: { goNext: () => void; flag?: boolean }) => { const { goNext } = props; goNext(); return null; };",
    "page.tsx": [
      "import { Step } from './step.tsx';",
      "declare function enabled(): boolean;",
      "function next() {}",
      "function other() {}",
      "function pick() {}",
      "export function First() { const extra = enabled() && { flag: true }; return <Step goNext={next} {...extra} />; }",
      "export function Second() { const more = enabled() && { goNext: pick }; return <Step goNext={other} {...more} />; }",
    ].join("\n"),
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, {
    adapters: [createTypeScriptAdapter([jsxRules, reactRules], jsxExtensions)],
  });
  assert.ok(!snapshot.unresolved.some((item) => item.expression === "goNext"));
  /** Labels of the functions one screen's Step usage reaches. */
  const reached = (label: string) => {
    const screen = snapshot.nodes.find((node) => node.label === label)!;
    const path = trace(snapshot, screen.id, "down");
    return ["next", "other", "pick"].filter((name) =>
      snapshot.nodes.some((node) => node.label === name && path.nodes.has(node.id)),
    );
  };
  assert.deepEqual(reached("First"), ["next"]);
  assert.deepEqual(reached("Second"), ["other", "pick"]);
});

test("calls inside components nothing renders are unreached rather than unresolved", async (t) => {
  const root = await sourceWorkspace({
    "parts.tsx": [
      "export function Trigger({onPress}:{onPress:()=>void}){return <button onClick={()=>onPress()}/>}",
      "export const Toggle=({onFlip}:{onFlip:()=>void})=>{const flip=()=>onFlip();return <button onClick={flip}/>};",
      "export function Routed({onLeave}:{onLeave:()=>void}){return <button onClick={()=>onLeave()}/>}",
      "export {Trigger as Unused};",
    ].join("\n"),
    "page.tsx":
      "export default function Page({onOpen}:{onOpen:()=>void}){return <button onClick={()=>onOpen()}/>}",
    "routes.ts": "import {Routed} from './parts.tsx';export const routes=[Routed];",
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, {
    adapters: [createTypeScriptAdapter([jsxRules, reactRules], jsxExtensions)],
  });
  // A default export may be a framework entry, and a component passed as a value may render.
  assert.deepEqual(snapshot.unresolved.map((item) => `${item.file}:${item.expression}`).sort(), [
    "page.tsx:onOpen",
    "parts.tsx:onLeave",
  ]);
  assert.deepEqual(
    snapshot.diagnostics
      .filter((item) => item.code === "UNREACHED_CALL")
      .map((item) => `${item.line}:${item.message}`),
    [
      "1:onPress (component Trigger is never rendered or referenced)",
      "2:onFlip (component Toggle is never rendered or referenced)",
    ],
  );
});

test("callbacks passed to built-in methods of a supplied value stay calls of the caller", async (t) => {
  const root = await sourceWorkspace({
    "main.ts": `export function load(id: string) { return fetch("/items/" + id); }
export const loadAll = (prefix: string, ids: string[]) =>
  Promise.all(ids.map((id) => load(prefix + id)));
export const keep = (ids: string[]) => ids.filter((id) => load(id));
export function page() { loadAll("a", ["b", "c"]); keep(["d"]); }
`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, { adapters: [createTypeScriptAdapter([reactRules])] });
  for (const [caller, method] of [
    ["loadAll", "ids.map"],
    ["keep", "ids.filter"],
  ]) {
    const owner = snapshot.nodes.find((node) => node.label === caller)!;
    const callback = snapshot.nodes.find((node) => node.label === `${method} callback`)!;
    assert.deepEqual(
      snapshot.edges
        .filter((edge) => edge.from === owner.id)
        .map((edge) => [edge.to === callback.id, edge.kind, edge.evidence]),
      [[true, "call", "callback-reference"]],
      caller,
    );
    const load = snapshot.nodes.find((node) => node.label === "load")!;
    assert.ok(trace(snapshot, owner.id, "down").nodes.has(load.id), caller);
  }
});

test("rendered JSX elements keep the guards around them", async (t) => {
  const root = await sourceWorkspace({
    "view.tsx": `function Badge() { return null; }
export function Card(props: { wide: boolean }) { return props.wide && <Badge />; }
`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, {
    adapters: [createTypeScriptAdapter([reactRules, jsxRules], jsxExtensions)],
  });
  const badge = snapshot.edges.find((edge) => edge.evidence === "jsx-component-reference")!;
  assert.deepEqual(
    [badge.invocation?.completion, badge.invocation?.conditions.map((item) => item.branch)],
    ["rendered", ["short-circuit-&&"]],
  );
});

test("values supplied through parameters outside React code keep framework-neutral evidence", async (t) => {
  const root = await sourceWorkspace({
    "server.ts": `function audit() { return 1; }
const wrap = (handler: () => number) => () => handler();
export const route = wrap(audit);
`,
    "view.tsx": `function audit() { return 1; }
function Button(props: { onPress: () => number }) { props.onPress(); return null; }
export function Screen() { return <Button onPress={audit} />; }
`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, {
    adapters: [createTypeScriptAdapter([reactRules, jsxRules], jsxExtensions)],
  });
  /** Evidence names of the callback edges in one file. */
  const evidence = (file: string) =>
    [...new Set(snapshot.edges.filter((edge) => edge.file === file).map((edge) => edge.evidence))]
      .filter((name) => /input|prop/.test(name))
      .sort();
  assert.ok(evidence("server.ts").length > 0);
  assert.ok(
    evidence("server.ts").every((name) => name.startsWith("source-")),
    evidence("server.ts").join(),
  );
  assert.ok(
    evidence("view.tsx").every((name) => name.startsWith("react-")),
    evidence("view.tsx").join(),
  );
});

test("callers that omit an optional prop supply no value to guarded calls in class and wrapped components", async (t) => {
  const root = await sourceWorkspace({
    "main.tsx": `import React from "react";
import { connect } from "react-redux";
function resize(open: boolean) { return open; }
type Props = { size?: number; onResize?: (open: boolean) => void };
class Guarded extends React.Component<Props> {
  toggle = () => { if (this.props.onResize && this.props.size) this.props.onResize(true); };
  render() { return <button onClick={this.toggle} />; }
}
class Unguarded extends React.Component<Props> {
  toggle = () => { this.props.onResize(true); };
  render() { return <button onClick={this.toggle} />; }
}
class Mapped extends React.Component<Props> {
  toggle = () => { if (this.props.onResize) this.props.onResize(true); };
  render() { return <button onClick={this.toggle} />; }
}
const Connected = connect((state: { size: number }) => ({ size: state.size }))(Mapped);
const withFrame = (Inner) => (props) => <Inner {...props} frame={1} />;
class Framed extends React.Component<Props> {
  componentDidMount() { const { onResize } = this.props; if (onResize) onResize(false); }
  render() { return null; }
}
const Outer = withFrame(Framed);
class Early extends React.Component<Props> {
  toggle = () => { if (!this.props.onResize) return; this.props.onResize(true); };
  render() { return <button onClick={this.toggle} />; }
}
class Defaults extends React.Component<Props> {
  static defaultProps = { size: 1 };
  toggle = () => { if (this.props.onResize) this.props.onResize(true); };
  render() { return <button onClick={this.toggle} />; }
}
class Supplied extends React.Component<Props> {
  static defaultProps = { onResize: undefined };
  toggle = () => { if (this.props.onResize) this.props.onResize(true); };
  render() { return <button onClick={this.toggle} />; }
}
export class Screen extends React.Component {
  handleResize = (open: boolean) => { resize(open); };
  render() {
    return (
      <>
        <Guarded onResize={this.handleResize} />
        <Guarded />
        <Unguarded onResize={this.handleResize} />
        <Unguarded />
        <Connected onResize={this.handleResize} />
        <Connected />
        <Outer />
        <Early onResize={this.handleResize} />
        <Early />
        <Defaults onResize={this.handleResize} />
        <Defaults />
        <Supplied onResize={this.handleResize} />
        <Supplied />
      </>
    );
  }
}
`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, {
    adapters: [createTypeScriptAdapter([jsxRules, reactRules], jsxExtensions)],
  });
  const lines = snapshot.unresolved.map((item) => item.line);
  for (const line of [6, 14, 20, 25, 30]) assert.ok(!lines.includes(line), `line ${line}`);
  // An unguarded call, or a default the class supplies, may still run without a known callback.
  for (const line of [10, 35]) assert.ok(lines.includes(line), `line ${line}`);
  const handler = snapshot.nodes.find((node) => node.label === "handleResize")!;
  for (const line of [6, 14])
    assert.ok(
      snapshot.edges.some((edge) => edge.line === line && edge.to === handler.id) ||
        snapshot.edges.some(
          (edge) =>
            edge.line === line &&
            snapshot.edges.some((next) => next.from === edge.to && next.to === handler.id),
        ),
      `line ${line}`,
    );
});

test("connect state mappers, including memoized selectors, supply the functions components call", async (t) => {
  const root = await sourceWorkspace({
    "main.tsx": `import React from "react";
import { connect } from "react-redux";
import { createSelector } from "reselect";
function describe(label: string) { return label; }
const popup = (title: string) => (onOpen: () => void) => ({ title: describe(title), onOpen });
const selector = createSelector([(state: { title: string }) => state.title], (title) => ({
  popup: popup(title),
}));
class Memoized extends React.Component<{ popup: ReturnType<typeof popup> }> {
  render() { return <h1>{this.props.popup(() => 1).title}</h1>; }
}
class Plain extends React.Component<{ popup: ReturnType<typeof popup> }> {
  render() { const { title } = this.props.popup(() => 2); return <h2>{title}</h2>; }
}
const First = connect(selector)(Memoized);
const Second = connect((state: { title: string }) => ({ popup: popup(state.title) }))(Plain);
export function Screen() { return <><First /><Second /></>; }
`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, {
    adapters: [createTypeScriptAdapter([jsxRules, reactRules], jsxExtensions)],
  });
  assert.deepEqual(
    snapshot.unresolved.filter((item) => /popup/.test(item.expression)).map((item) => item.line),
    [],
  );
  const screen = snapshot.nodes.find((node) => node.label === "Screen")!;
  assert.ok(
    snapshot.nodes.some(
      (node) => node.label === "describe" && trace(snapshot, screen.id, "down").nodes.has(node.id),
    ),
  );
});

test("a callback prop read from a constant object by a literal-union key reaches each candidate", async (t) => {
  const root = await sourceWorkspace({
    "main.tsx": [
      "type Kind='image'|'video';",
      "function sendImage(){return 1}function sendVideo(){return 2}function sendOther(){return 3}",
      "const SEND_BY_KIND={image:sendImage,video:sendVideo,other:sendOther} as const;",
      "function Picker({onSend}:{onSend:()=>number}){return <button onClick={()=>onSend()}/>}",
      "function Field({kind}:{kind:Kind}){return <Picker onSend={SEND_BY_KIND[kind]}/>}",
      "function Other({onSend}:{onSend:()=>number}){return <button onClick={()=>onSend()}/>}",
      "function Wide({kind}:{kind:string}){return <Other onSend={(SEND_BY_KIND as Record<string,()=>number>)[kind]}/>}",
      "export function Screen(){return <><Field kind='image'/><Wide kind='x'/></>}",
    ].join("\n"),
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, {
    adapters: [createTypeScriptAdapter([jsxRules, reactRules], jsxExtensions)],
  });
  const field = snapshot.nodes.find((node) => node.label === "Field")!;
  const path = trace(snapshot, field.id, "down");
  const reached = snapshot.nodes
    .filter((node) => node.label.startsWith("send") && path.nodes.has(node.id))
    .map((node) => node.label)
    .sort();
  assert.deepEqual(reached, ["sendImage", "sendVideo"]);
  // A key the compiler cannot narrow to literals stays unresolved.
  assert.deepEqual(
    snapshot.unresolved.map((item) => item.expression),
    ["onSend"],
  );
});
