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
