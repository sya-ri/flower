import { test } from "node:test";
import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { analyze, parseConfig } from "../src/index.ts";
import { createTypeScriptAdapter } from "../addons/typescript/src/index.ts";
import { reactRules } from "../addons/react/src/index.ts";
import { sourceWorkspace } from "./helpers.ts";

test("route tables become screens that history calls, navigate, and links reach by path", async (t) => {
  const root = await sourceWorkspace({
    "paths.ts": `export enum ShopPath { Cart = "/cart", Item = "/items/:id(\\\\d+)", Order = "/orders/:orderID/detail" }
export enum AccountPath { Login = "/login" }
export const Path = { ...ShopPath, ...AccountPath };`,
    "app.tsx": `import { Route, Switch, useHistory, useNavigate, Link, Redirect, generatePath } from "react-router-dom";
import { createBrowserHistory } from "history";
import { Path } from "./paths.ts";
const browser = createBrowserHistory();
class Cart { componentDidMount() { this.props.history.push(Path.Login); } render() { return <Link to={\`\${Path.Cart}?from=\${1}\`}>cart</Link>; } }
function Item() {
  const history = useHistory();
  const open = (id: string) => history.push(generatePath(Path.Order, { orderID: id }));
  const back = () => history.replace(Path.Order.replace(":orderID", "1"));
  return <button onClick={() => { open("1"); back(); }} />;
}
function Login() { const navigate = useNavigate(); navigate("/items/" + 7); return <Redirect to={{ pathname: Path.Cart }} />; }
function Order(props: { next: string }) { const history = useHistory(); history.push("/elsewhere"); history.push(props.next); return null; }
function Missing() { return null; }
export function leave() { browser.replace({ pathname: "/login" }); }
const table = [
  { path: Path.Cart, component: Cart },
  { path: [Path.Login, "/sign-in"], component: Login },
  { path: Path.Item, component: Item },
  { path: Path.Order, component: Order },
  { path: "/:missing*", component: Missing },
];
export function App() {
  return (
    <Switch>
      {table.map((route) => {
        const { path, component: Page } = route;
        return <Route key={String(path)} path={path}>{(props) => <Page {...props} />}</Route>;
      })}
    </Switch>
  );
}
`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, {
    adapters: [createTypeScriptAdapter([reactRules], [".ts", ".tsx"])],
  });
  /**
   * Label of a node by identity.
   */
  const label = (id: string) => snapshot.nodes.find((node) => node.id === id)?.label;
  assert.deepEqual(
    snapshot.nodes
      .filter((node) => node.kind === "screen")
      .map((node) => node.label)
      .sort(),
    ["/:missing*", "/cart", "/items/:id(\\d+)", "/login", "/orders/:orderID/detail", "/sign-in"],
  );
  const rendered = new Set(
    snapshot.edges
      .filter((edge) => edge.evidence === "react-router-screen")
      .map(
        (edge) =>
          `${label(edge.from)} ${snapshot.nodes.find((node) => node.id === edge.to)?.file}:${label(edge.to)}`,
      ),
  );
  for (const [screen, component] of [
    ["/cart", "render"],
    ["/login", "Login"],
    ["/sign-in", "Login"],
    ["/items/:id(\\d+)", "Item"],
  ])
    assert.ok(rendered.has(`${screen} app.tsx:${component}`), screen);
  const navigations = new Set(
    snapshot.edges
      .filter((edge) => edge.kind === "navigation")
      .map((edge) => `${label(edge.from)} -> ${label(edge.to)}`),
  );
  assert.ok(
    snapshot.edges
      .filter((edge) => edge.kind === "navigation")
      .every((edge) => edge.relation === "handoff"),
  );
  assert.deepEqual([...navigations].sort(), [
    "Login -> /cart",
    "Login -> /items/:id(\\d+)",
    "back -> /orders/:orderID/detail",
    "componentDidMount -> /login",
    "leave -> /login",
    "open -> /orders/:orderID/detail",
    "render -> /cart",
  ]);
  assert.deepEqual(
    snapshot.unresolved
      .filter((item) => item.reason.includes("navigation"))
      .map((item) => `${item.reason} ${item.expression}`)
      .sort(),
    ["dynamic-navigation props.next", 'navigation-not-found "/elsewhere"'],
  );
});

test("a navigation prefers the screens of its own project when several projects share a path", async (t) => {
  /**
   * One application registering `/home` and navigating to it.
   */
  const app = (name: string) =>
    `import { Route, useHistory } from "react-router-dom";
function Home() { return null; }
export function Go${name}() { const history = useHistory(); history.push("/home"); return null; }
export function App${name}() { return <Route path="/home" component={Home} />; }`;
  const root = await sourceWorkspace({
    "first/app.tsx": app("First"),
    "second/app.tsx": app("Second"),
    "shared/link.tsx": `import { Link } from "react-router-dom";
export function Shared() { return <Link to="/home">home</Link>; }`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, {
    config: parseConfig({
      projects: ["first", "second", "shared"].map((name) => ({ root: name, runtime: "browser" })),
    }),
    adapters: [createTypeScriptAdapter([reactRules], [".tsx"])],
  });
  /**
   * The files of the screens a function navigates to.
   */
  const targets = (from: string) =>
    snapshot.edges
      .filter(
        (edge) =>
          edge.kind === "navigation" &&
          snapshot.nodes.find((node) => node.id === edge.from)?.label === from,
      )
      .map((edge) => snapshot.nodes.find((node) => node.id === edge.to)?.file)
      .sort();
  assert.deepEqual(targets("GoFirst"), ["first/app.tsx"]);
  assert.deepEqual(targets("GoSecond"), ["second/app.tsx"]);
  assert.deepEqual(targets("Shared"), ["first/app.tsx", "second/app.tsx"]);
});

test("route components chosen by conditional wrappers or reassigned variables reach their screens", async (t) => {
  const root = await sourceWorkspace({
    "app.tsx": `import React from "react";
import { Route } from "react-router-dom";
const compose = (...fns: Function[]) => (value: any) => [...fns].reverse().reduce((acc, fn) => fn(acc), value);
const header = (Page: any) => (props: any) => <Page {...props} />;
const footer = (Page: any) => (props: any) => <Page {...props} />;
const boundary = (Page: any) => (props: any) => <Page {...props} />;
const wide = Math.random() > 0.5;
const Layout = wide ? compose(header, footer) : compose(footer);
class Done extends React.Component { render() { return null; } }
const DonePage = Layout(boundary(Done));
function List() { return null; }
let content = null;
if (wide) content = header(List);
else if (Math.random() > 0.5) content = footer(List);
else content = List;
const ListPage = boundary(content);
function First() { return null; }
function Second() { return null; }
const Either = boundary(wide ? First : Second);
const Plain = compose();
function Bag() { return null; }
const BagPage = Plain(boundary(Bag));
export function App() {
  return (
    <>
      <Route path="/done" component={DonePage} />
      <Route path="/list" component={ListPage} />
      <Route path="/either" component={Either} />
      <Route path="/bag" component={BagPage} />
    </>
  );
}
`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, {
    adapters: [createTypeScriptAdapter([reactRules], [".tsx"])],
  });
  /**
   * Label of a node by identity.
   */
  const label = (id: string) => snapshot.nodes.find((node) => node.id === id)?.label;
  assert.deepEqual(
    snapshot.edges
      .filter((edge) => edge.evidence === "react-router-screen")
      .map((edge) => `${label(edge.from)} ${label(edge.to)}`)
      .sort(),
    ["/bag Bag", "/done render", "/list List"],
  );
});

test("document location navigations hand off to screens below the router's basename", async (t) => {
  const root = await sourceWorkspace({
    "tsconfig.json": '{"compilerOptions":{"lib":["dom","es2022"],"jsx":"react-jsx"}}',
    "app.tsx": `import { Route, Router } from "react-router-dom";
import { createBrowserHistory } from "history";
declare const REGION: string;
declare function nextUrl(): string;
const browser = createBrowserHistory({ basename: \`/\${REGION}/en\` });
function Orders() { return null; }
function Pay() {
  window.location.href = \`\${window.location.origin}/\${REGION}/en/orders?done=1\`;
  location.assign("/jp/en/orders");
  window.location.replace("https://pay.example.com/start");
  window.location.href = nextUrl();
  location.href = "/elsewhere";
  interface Location { href: string }
  const draft: Location = { href: "" };
  draft.href = "/jp/en/orders";
  return null;
}
export function App() {
  return (
    <Router history={browser}>
      <Route path="/orders" component={Orders} />
      <Route path="/pay" component={Pay} />
    </Router>
  );
}
`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, {
    adapters: [createTypeScriptAdapter([reactRules], [".tsx"])],
  });
  /**
   * Label of a node by identity.
   */
  const label = (id: string) => snapshot.nodes.find((node) => node.id === id)?.label;
  const navigations = snapshot.edges.filter((edge) => edge.kind === "navigation");
  assert.deepEqual(
    navigations.map((edge) => `${label(edge.from)} -> ${label(edge.to)} ${edge.line}`).sort(),
    ["Pay -> /orders 8", "Pay -> /orders 9"],
  );
  assert.ok(navigations.every((edge) => edge.relation === "handoff"));
  // Leaving for another page or application is not an analysis gap.
  assert.deepEqual(
    snapshot.unresolved.filter((item) => item.reason.includes("navigation")),
    [],
  );
});

test("connected route components chosen by conditionals keep the props their connect injects", async (t) => {
  const root = await sourceWorkspace({
    "page.tsx": `import React from "react";
import { connect } from "react-redux";
const frame = (Inner: any) => class Frame extends React.Component { render() { return <Inner {...this.props} />; } };
class Coupons extends React.Component<any> {
  componentDidMount() { this.props.load(); }
  render() { return null; }
}
const connected = connect(null, (dispatch: any) => ({ load: () => dispatch({ type: "load" }) }))(Coupons);
export default Math.random() > 0.5 ? frame(connected) : connected;
`,
    "routes.tsx": `import { Route } from "react-router-dom";
import Coupons from "./page.tsx";
export function App() { return <Route path="/coupons" component={Coupons} />; }
`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, {
    adapters: [createTypeScriptAdapter([reactRules], [".tsx"])],
  });
  assert.ok(
    snapshot.edges.some(
      (edge) =>
        edge.evidence === "react-router-screen" &&
        snapshot.nodes.find((node) => node.id === edge.to)?.id === "function:page.tsx:6:render#3",
    ),
  );
  assert.deepEqual(
    snapshot.unresolved.map((item) => item.expression),
    [],
  );
});

test("route components reach their screens through Redux compose and wrappers that render them without props", async (t) => {
  const root = await sourceWorkspace({
    "app.tsx": `import React from "react";
import { Route } from "react-router-dom";
import { compose } from "redux";
import { connect } from "react-redux";
const frame = (Page: any) => (props: any) => <Page {...props} />;
const guard = (Page: any, message: string) => (props: any) => <Page {...props} title={message} />;
function NotFound() { return null; }
function missing(Page: any, strict: boolean) {
  const Framed = strict ? frame(Page) : guard(Page, "x");
  class Missing extends React.Component<{ gone: boolean }> {
    render() { return this.props.gone ? <NotFound /> : <Framed />; }
  }
  return connect((state: any) => ({ gone: state.gone }))(Missing);
}
function Orders(props: { title?: string; gone?: boolean }) { return null; }
const OrdersPage = compose(frame, (Page: any) => guard(Page, "orders"), connect(() => ({})))(Orders);
function Detail(props: { gone?: boolean }) { return null; }
const DetailPage = missing(Detail, true);
export function App() {
  return (
    <>
      <Route path="/orders" component={OrdersPage} />
      <Route path="/orders/:id" component={DetailPage} />
    </>
  );
}
`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, {
    adapters: [createTypeScriptAdapter([reactRules], [".tsx"])],
  });
  /**
   * Label of a node by identity.
   */
  const label = (id: string) => snapshot.nodes.find((node) => node.id === id)?.label;
  assert.deepEqual(
    snapshot.edges
      .filter((edge) => edge.evidence === "react-router-screen")
      .map((edge) => `${label(edge.from)} ${label(edge.to)}`)
      .sort(),
    ["/orders Orders", "/orders/:id Detail"],
  );
});

test("route tables read by callback parameters pair each path with the component beside it", async (t) => {
  const root = await sourceWorkspace({
    "app.tsx": `import React from "react";
import { Route, Switch } from "react-router-dom";
function Home() { return null; }
function Cart() { return null; }
function Help() { return null; }
const routes = [{ path: "/", component: Home }, { path: "/cart", component: Cart }];
const pages = [{ url: "/help", page: Help }];
export function App() {
  return (
    <Switch>
      {routes.map(({ path, component }) => <Route key={path} path={path} component={component} />)}
      {pages.map(({ url, page: View }) => <Route key={url} path={url} component={View} />)}
    </Switch>
  );
}
`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, {
    adapters: [createTypeScriptAdapter([reactRules], [".tsx"])],
  });
  /**
   * Label of a node by identity.
   */
  const label = (id: string) => snapshot.nodes.find((node) => node.id === id)?.label;
  assert.deepEqual(
    snapshot.edges
      .filter((edge) => edge.evidence === "react-router-screen")
      .map((edge) => `${label(edge.from)} ${label(edge.to)}`)
      .sort(),
    ["/ Home", "/cart Cart", "/help Help"],
  );
  assert.deepEqual(snapshot.unresolved, []);
});

test("paths a source helper returns read the arguments of the navigating call", async (t) => {
  const root = await sourceWorkspace({
    "app.tsx": `import { Route, Switch, useHistory } from "react-router-dom";
declare function seen(): boolean;
const withSource = (id: string, url: string) => {
  if (!url) return url;
  if (!seen()) return url;
  return url.includes("?") ? \`\${url}&from=\${id}\` : \`\${url}?from=\${id}\`;
};
const anywhere = (url: string) => (seen() ? url : location.pathname);
function Item() { return null; }
function List() {
  const history = useHistory();
  const open = (id: string) => history.push(withSource(id, \`/items/\${id}\`));
  const away = () => history.push(anywhere("/items/1"));
  return <button onClick={() => { open("1"); away(); }} />;
}
export function App() {
  return (
    <Switch>
      <Route path="/items/:id" component={Item} />
      <Route path="/" component={List} />
    </Switch>
  );
}
`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, {
    adapters: [createTypeScriptAdapter([reactRules], [".tsx"])],
  });
  /**
   * Label of a node by identity.
   */
  const label = (id: string) => snapshot.nodes.find((node) => node.id === id)?.label;
  assert.deepEqual(
    snapshot.edges
      .filter((edge) => edge.kind === "navigation")
      .map((edge) => `${label(edge.from)} -> ${label(edge.to)}`),
    ["open -> /items/:id"],
  );
  // A return that reads no static path, such as the current pathname, leaves the location unknown.
  assert.deepEqual(
    snapshot.unresolved
      .filter((item) => item.reason.includes("navigation"))
      .map((item) => `${item.reason} ${item.expression}`),
    ['dynamic-navigation anywhere("/items/1")'],
  );
});
