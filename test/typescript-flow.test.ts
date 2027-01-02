import { test } from "node:test";
import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { analyze, trace } from "../src/index.ts";
import { createTypeScriptAdapter } from "../addons/typescript/src/index.ts";
import { sourceWorkspace } from "./helpers.ts";

test("replacing a runtime receiver retains standard methods while source callback fields still follow assignments", async (t) => {
  const root = await sourceWorkspace({
    "main.ts": `const state:{values:number[]|null}={values:null};export function prepare(){state.values=[]}export function write(){if(state.values)state.values.push(1)}const property={value:{save:()=>{}}};export function override(input){property.value=input}export function unknown(){property.value.save()}`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, { adapters: [createTypeScriptAdapter()] });
  const write = snapshot.nodes.find((node) => node.label === "write")!;
  assert.ok(!snapshot.unresolved.some((item) => item.from === write.id));
  assert.ok(snapshot.unresolved.some((item) => item.expression === "property.value.save"));
});

test("closures retain creation guards for constant receivers without trusting mutable member guards", async (t) => {
  const root = await sourceWorkspace({
    "main.ts": `function save(){}function choose(flag){return flag?{save}:null}export function captured(flag){const selected=choose(flag);const operation=selected?()=>selected.save():undefined;operation?.()}export function mutable(flag){const state={current:choose(flag)};const operation=state.current?()=>state.current.save():undefined;state.current=null;operation?.()}`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, { adapters: [createTypeScriptAdapter()] });
  const captured = snapshot.nodes.find((node) => node.label === "captured")!;
  const reachable = trace(snapshot, captured.id, "down");
  assert.ok(snapshot.nodes.some((node) => node.label === "save" && reachable.nodes.has(node.id)));
  assert.ok(!snapshot.unresolved.some((item) => reachable.nodes.has(item.from)));
  assert.ok(snapshot.unresolved.some((item) => item.expression === "state.current.save"));
});

test("captured runtime method overrides take precedence over standard declaration ownership", async (t) => {
  const root = await sourceWorkspace({
    "main.ts": `const values:number[]=[];export function patch(input){values.push=input}export function changed(){values.push(1)}const selected:number[]=[];function append(input){return 1}export function replace(){selected.push=append}export function known(){selected.push(1)}`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, { adapters: [createTypeScriptAdapter()] });
  const changed = snapshot.nodes.find((node) => node.label === "changed")!;
  assert.ok(snapshot.unresolved.some((item) => item.from === changed.id));
  const known = snapshot.nodes.find((node) => node.label === "known")!;
  assert.ok(!snapshot.unresolved.some((item) => item.from === known.id));
  assert.ok(
    snapshot.nodes.some(
      (node) => node.label === "append" && trace(snapshot, known.id, "down").nodes.has(node.id),
    ),
  );
});

test("captured object assignments retain lifecycle callbacks and opaque overrides", async (t) => {
  const root = await sourceWorkspace({
    "main.ts": `function save(){}function replacement(){}const state:{current:{status:'idle'}|{status:'ready',save:()=>void}}={current:{status:'idle'}};export function register(){state.current={status:'ready',save}}export function dispatch(){const current=state.current;if(current.status==='ready')current.save()}const changing={current:{save}};const alias=changing.current;export function change(){alias.save=replacement}export function forwarded(){changing.current.save()}const unsafe={current:{save}};export function overwrite(input){unsafe.current=input}export function unknown(){unsafe.current.save()}const computed={save};export function assign(key,input){computed[key]=input}export function dynamic(){computed.save()}const deleted={save};export function remove(){delete deleted.save}export function absent(){deleted.save()}`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, { adapters: [createTypeScriptAdapter()] });
  for (const label of ["dispatch", "forwarded"]) {
    const owner = snapshot.nodes.find((node) => node.label === label)!;
    assert.ok(!snapshot.unresolved.some((item) => item.from === owner.id), label);
    assert.ok(
      snapshot.nodes.some(
        (node) => node.label === "save" && trace(snapshot, owner.id, "down").nodes.has(node.id),
      ),
    );
  }
  const forwarded = snapshot.nodes.find((node) => node.label === "forwarded")!;
  assert.ok(
    snapshot.nodes.some(
      (node) =>
        node.label === "replacement" && trace(snapshot, forwarded.id, "down").nodes.has(node.id),
    ),
  );
  for (const label of ["unknown", "dynamic", "absent"]) {
    const owner = snapshot.nodes.find((node) => node.label === label)!;
    assert.ok(
      snapshot.unresolved.some((item) => item.from === owner.id),
      label,
    );
  }
});

test("an unknown initializer or write stops resolution before later assignments", async (t) => {
  const root = await sourceWorkspace({
    "main.ts": `
      function save() {}
      function replace() {}
      function skipped() {}
      export function run(input: () => void, flag: boolean) {
        const initial = { save: input };
        const changed = { save };
        const known = { save };
        if (flag) {
          initial.save = skipped;
          changed.save = input;
          known.save = replace;
        } else {
          changed.save = skipped;
        }
        initial.save();
        changed.save();
        known.save();
      }
    `,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const visited = new Set<string>();
  const adapter = createTypeScriptAdapter([
    () => ({
      id: "observe-values",
      /**
       * Observe which writes the solver visits without supplying values or timing the traversal.
       */
      resolveValue(node) {
        visited.add(node.getText());
        return undefined;
      },
    }),
  ]);
  const snapshot = await analyze(root, { adapters: [adapter] });
  const calls = snapshot.edges.filter((edge) => edge.kind === "call");
  const targets = snapshot.nodes.filter((node) => calls.some((edge) => edge.to === node.id));
  assert.deepEqual(targets.map((node) => node.label).sort(), ["replace", "save"]);
  assert.deepEqual(snapshot.unresolved.map((item) => item.expression).sort(), [
    "changed.save",
    "initial.save",
  ]);
  assert.ok(visited.has("replace"));
  assert.ok(!visited.has("skipped"));
});

test("runtime discriminants select source alternatives while unknown objects retain their gaps", async (t) => {
  const root = await sourceWorkspace({
    "main.ts": `function save(){}function choice(flag){return flag?{status:'ready',save}:{status:'idle'}}function invoke(input){input.save()}export function selected(flag){const value=choice(flag);if(value.status==='ready')invoke(value)}export function early(flag){const value=choice(flag);if(value.status!=='ready'||!flag)return;value.save()}export function unknown(input){const value=input;if(value.status==='ready')value.save()}export function unrelated(flag,other){const value=choice(flag);if(other.status==='ready')value.save()}export function unguarded(flag){const value=choice(flag);value.save()}export function gated(flag:boolean){const callback=flag&&save;const output=callback?callback():undefined;return output}function required(callback=save){callback()}export function defaults(flag:boolean){required(flag&&save)}`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, { adapters: [createTypeScriptAdapter()] });
  for (const label of ["invoke", "selected", "early", "gated"]) {
    const owner = snapshot.nodes.find((node) => node.label === label)!;
    assert.ok(!snapshot.unresolved.some((item) => item.from === owner.id), label);
  }
  for (const label of ["unknown", "unrelated", "unguarded", "required"]) {
    const owner = snapshot.nodes.find((node) => node.label === label)!;
    assert.ok(
      snapshot.unresolved.some((item) => item.from === owner.id),
      label,
    );
  }
});

test("source callback inputs retain call context through defaults, object members, and forwarding", async (t) => {
  const root = await sourceWorkspace({
    "main.ts": `function saveA(){}function saveB(){}function invoke({actions}){const{save}=actions;save();actions.save()}function forward(options){invoke(options)}const a={actions:{save:saveA}};const b={actions:{save:saveB}};export function screenA(){forward(a)}export function screenB(){forward(b)}function timed(clock=Date.now){clock()}export function run(){timed()}`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, { adapters: [createTypeScriptAdapter()] });
  assert.equal(snapshot.unresolved.length, 0);
  for (const name of ["A", "B"]) {
    const screen = snapshot.nodes.find((node) => node.label === `screen${name}`)!;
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
});

test("optional source inputs preserve omissions and conditional spread alternatives", async (t) => {
  const root = await sourceWorkspace({
    "main.ts": `function saveA(){}function saveB(){}function optional(clock){clock?.();if(clock)clock();clock&&clock()}function required(clock){clock()}function object({save}){save?.()}export function run(flag){optional();optional(saveA);required();object({save:saveA,...(flag?{save:saveB}:{})})}`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, { adapters: [createTypeScriptAdapter()] });
  const optional = snapshot.nodes.find((node) => node.label === "optional")!;
  const required = snapshot.nodes.find((node) => node.label === "required")!;
  assert.ok(!snapshot.unresolved.some((item) => item.from === optional.id));
  assert.ok(snapshot.unresolved.some((item) => item.from === required.id));
  const run = snapshot.nodes.find((node) => node.label === "run")!;
  for (const name of ["saveA", "saveB"])
    assert.ok(
      snapshot.nodes.some(
        (node) => node.label === name && trace(snapshot, run.id, "down").nodes.has(node.id),
      ),
    );
  assert.ok(
    snapshot.edges.every(
      (edge) =>
        !snapshot.nodes.find((node) => node.id === edge.to)?.properties?.valueAbsent ||
        edge.kind === "reference",
    ),
  );
});

test("literal module fulfillment callbacks retain source factories and their callable inputs", async (t) => {
  const root = await sourceWorkspace({
    "worker.ts": `function finish(){}export function start(allowed){allowed();return finish}`,
    "main.ts": `function check(){}export function run(){return import('./worker.ts').then(({start})=>{const stop=start(check);stop()})}export function unknown(name){return import(name).then(({start})=>start())}`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, { adapters: [createTypeScriptAdapter()] });
  for (const expression of ["allowed", "stop"])
    assert.ok(!snapshot.unresolved.some((item) => item.expression === expression), expression);
  const run = snapshot.nodes.find((node) => node.label === "run")!;
  for (const label of ["check", "finish"])
    assert.ok(
      snapshot.nodes.some(
        (node) => node.label === label && trace(snapshot, run.id, "down").nodes.has(node.id),
      ),
      label,
    );
  assert.ok(snapshot.unresolved.some((item) => item.expression === "ImportKeyword"));
  assert.equal(snapshot.unresolved.filter((item) => item.expression === "start").length, 1);
});

test("recursive higher-order factories terminate without inventing a callable destination", async (t) => {
  const root = await sourceWorkspace({
    "main.ts": `function factory(){return factory()}function forward(value){return value}export function run(){const callback=forward(factory());callback()}`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, { adapters: [createTypeScriptAdapter()] });
  assert.ok(snapshot.unresolved.some((item) => item.expression === "callback"));
});

test("recursive member paths terminate while finite self references can consume a remaining path", async (t) => {
  const root = await sourceWorkspace({
    "main.ts": `function save(){}const object={self:()=>object,save};function recurse(input){return input.branch}function expanding(){return recurse(expanding())}export function run(){object.self().save();const value=expanding();value.branch.save()}`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, { adapters: [createTypeScriptAdapter()] });
  assert.ok(snapshot.unresolved.some((item) => item.expression === "value.branch.save"));
  assert.ok(
    snapshot.edges.some(
      (edge) => snapshot.nodes.find((node) => node.id === edge.to)?.label === "save",
    ),
  );
});

test("guarded nullable factory members retain source inputs without accepting an unrelated receiver guard", async (t) => {
  const root = await sourceWorkspace({
    "main.ts": `function save(){}function factory(flag){if(!flag)return;return{invoke(callback){callback()}}}export function run(flag){const actions=factory(flag);return actions?actions.invoke(save):undefined}function bad(input){if(input)input.save();input.save?.()}export function invalid(){bad({});bad(undefined)}`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, { adapters: [createTypeScriptAdapter()] });
  assert.ok(
    !snapshot.unresolved.some((item) => ["actions.invoke", "callback"].includes(item.expression)),
  );
  assert.equal(snapshot.unresolved.filter((item) => item.expression === "input.save").length, 2);
});

test("factory member alternatives retain all captured implementations and callback callers", async (t) => {
  const root = await sourceWorkspace({
    "main.ts": `function save(){}function one(){return{invoke(callback){callback()}}}function two(){return{invoke(callback){callback()}}}export function run(flag){const service=flag?one():two();service.invoke(save)}`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, { adapters: [createTypeScriptAdapter()] });
  assert.equal(snapshot.unresolved.length, 0);
  const run = snapshot.nodes.find((node) => node.label === "run")!;
  const path = trace(snapshot, run.id, "down");
  assert.equal(
    snapshot.nodes.filter((node) => node.label === "invoke" && path.nodes.has(node.id)).length,
    2,
  );
});

test("forwarded undefined activates parameter defaults while explicit null preserves absence", async (t) => {
  const root = await sourceWorkspace({
    "main.ts": `function save(){}function invoke(callback=save){callback?.()}function forward(callback){invoke(callback)}export function omitted(){forward(undefined)}export function explicitNull(){forward(null)}`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, { adapters: [createTypeScriptAdapter()] });
  assert.equal(snapshot.unresolved.length, 0);
  for (const name of ["omitted", "explicitNull"]) {
    const source = snapshot.nodes.find((node) => node.label === name)!;
    const path = trace(snapshot, source.id, "down");
    assert.equal(
      snapshot.nodes.some((node) => node.label === "save" && path.nodes.has(node.id)),
      name === "omitted",
    );
  }
});

test("source factories and shorthand members retain captured callable bodies", async (t) => {
  const root = await sourceWorkspace({
    "main.ts": `function save(){}function factory(){return{save}}const actions:{save:()=>void}=factory();export function run(){actions.save()}function opaque(operation){operation()}export function unknown(options){opaque(options.save)}export function mutable(){let callback=save;callback()}`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, { adapters: [createTypeScriptAdapter()] });
  const run = snapshot.nodes.find((node) => node.label === "run")!;
  assert.ok(
    snapshot.nodes.some(
      (node) => node.label === "save" && trace(snapshot, run.id, "down").nodes.has(node.id),
    ),
  );
  for (const expression of ["operation", "callback"])
    assert.ok(
      snapshot.unresolved.some((item) => item.expression === expression),
      expression,
    );
});

test("nested destructuring keeps only values present at every pattern level above the binding", async (t) => {
  const root = await sourceWorkspace({
    "main.ts": `function wrap(payload?) { return payload === undefined ? { kind: "empty" } : { kind: "full", payload }; }
function run({ payload: { done } }) { done(); }
function optional({ payload }) { payload.done(); }
function finish() {}
export function start() { run(wrap({ done: finish })); optional(wrap({ done: finish })); }`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, { adapters: [createTypeScriptAdapter([])] });
  assert.deepEqual(
    snapshot.unresolved.map((row) => `${row.line}:${row.expression}`),
    ["3:payload.done"],
  );
  const finish = snapshot.nodes.find((node) => node.label === "finish")!;
  assert.ok(snapshot.edges.some((edge) => edge.line === 2 && edge.to === finish.id));
});

test("array destructuring reads the positions of returned array literals", async (t) => {
  const root = await sourceWorkspace({
    "main.ts": `function save() {}
function load() {}
function pair() { return [save, load] as const; }
function holes(flag: boolean) { return flag ? [save, , load] : [save]; }
function spread(rest: (() => void)[]) { return [...rest, save]; }
export function start(flag: boolean, rest: (() => void)[]) {
  const [first, second] = pair(); first(); second();
  const [, missing, last] = holes(flag); if (last) last(); missing();
  const [unknown] = spread(rest); unknown();
}`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, { adapters: [createTypeScriptAdapter([])] });
  // A hole and a position past the end read undefined; a spread hides the positions after it.
  assert.deepEqual(
    snapshot.unresolved.map((row) => `${row.line}:${row.expression}`),
    ["8:missing", "9:unknown"],
  );
  /** Labels of the functions that calls on one line reach. */
  const reached = (line: number) =>
    snapshot.edges
      .filter((edge) => edge.line === line && edge.evidence === "typescript-source-value")
      .map((edge) => snapshot.nodes.find((node) => node.id === edge.to)!.label)
      .filter((label) => label === "save" || label === "load")
      .sort();
  assert.deepEqual(reached(7), ["load", "save"]);
  assert.deepEqual(reached(8), ["load"]);
});

test("curried functions lead to the functions they return, also through instantiation expressions", async (t) => {
  const root = await sourceWorkspace({
    "main.ts": `function send(path: string) { return path.length; }
export const outer = (base: string) => (id: string) => send(base + id);
export function block(base: string) { return function inner(id: string) { return send(base + id); }; }
export const typed = <T,>(base: string) => (id: T) => send(base + String(id));
export function apply() { return typed("a")<number>(1); }
export function each(ids: number[]) { return ids.map(typed<number>("b")); }
`,
  });
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = await analyze(root, { adapters: [createTypeScriptAdapter()] });
  /** Captured node with this label and line. */
  const node = (label: string, line?: number) =>
    snapshot.nodes.find(
      (item) => item.label === label && (line === undefined || item.line === line),
    )!;
  const send = node("send");
  for (const label of ["outer", "block", "typed", "apply", "each"])
    assert.ok(trace(snapshot, node(label).id, "down").nodes.has(send.id), label);
  assert.equal(
    snapshot.edges.filter((edge) => edge.evidence === "typescript-returned-function").length,
    3,
  );
});
